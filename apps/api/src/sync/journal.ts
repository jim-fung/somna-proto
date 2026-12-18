import { connect, type Transaction } from "@tursodatabase/database"
import { snapshotStore, type SnapshotStore } from "../recovery/snapshot.ts"
import { trainingStore, trainingTables } from "./training.ts"
import type { TrainingEdit, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { createHash, createHmac } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Schema } from "effect"
import { OwnerIdSchema } from "../../../../packages/domain/src/dream.ts"
import {
  DAY_MS,
  Policy,
  PolicyChange,
  PolicyPreview,
  defaultPolicy,
  defaultSettings,
  type ExpiryImpact,
  type Lifecycle,
  type PolicyState
} from "../../../../packages/domain/src/retention.ts"
import { ChangePage, SyncOperation, type OperationReceipt, type SyncWindow, type SyncRecord, type SyncValue } from "../../../../packages/domain/src/sync.ts"
import { journalConflict, journalOpen, journalSeal } from "./journalCrypto.ts"
import {
  journalAccepts,
  journalMerge,
  journalPurged,
  journalPurgedConflicts,
  journalRecordOf,
  journalStaleApproval
} from "./journalMerge.ts"
import {
  journalAudioEnded,
  journalAnchor,
  journalSettled,
  journalCurrent,
  journalNoLife,
  journalPurgedLife,
  journalWithoutEnded,
  type JournalLife
} from "./journalLife.ts"

/**
 * The server journal: one Turso file per server, separate from the account
 * database. Every accepted operation writes its new version, its receipt and
 * its change number in one transaction. Values, proposals, lifecycles,
 * receipts and policies are sealed at rest; only opaque ids, versions and
 * numbers are readable in the file. The one failure is Error("conflict");
 * nothing is logged.
 *
 * The caller serializes calls to one journal.
 */
export interface Journal {
  readonly snapshots: SnapshotStore
  owners(): Promise<readonly string[]>
  forgetOwner(owner: string): Promise<void>
  training(owner: string): Promise<readonly TrainingRecord[]>
  practice(owner: string, edit: TrainingEdit): Promise<TrainingRecord>
  /** Current records changed after `after`, oldest change first, with the account's policy. */
  changes(owner: string, after: number, epoch?: string, resume?: SyncWindow): Promise<ChangePage>
  /** Applies one operation. A repeated operation id returns its first answer. */
  apply(owner: string, op: SyncOperation): Promise<SyncRecord>
  receipt(owner: string, id: string, operationId: string): Promise<OperationReceipt>
  get(owner: string, id: string): Promise<SyncRecord | null>
  /** Every version of one entry, newest first. Empty while it sits in the trash. */
  history(owner: string, id: string): Promise<readonly SyncRecord[]>
  /** Marks a kept recording's audio as verified. Refuses anything else; repeating it changes nothing. */
  publish(owner: string, id: string): Promise<SyncRecord>
  /** The account's retention policy; the default until it is configured. */
  settings(owner: string): Promise<PolicyState>
  /** What a policy would end. Its token holds for exactly this account, revision and set of entries. */
  preview(owner: string, policy: PolicyChange): Promise<PolicyPreview>
  /** Installs a policy shown by `preview`. A token from another revision or another set of entries is refused. */
  configure(owner: string, preview: PolicyPreview): Promise<PolicyState>
  /**
   * Enforces deadlines: deletes trash whose day has come, ends cloud audio and
   * machine text past their time, and removes ended text from older versions
   * and receipts. Returns every entry that changed, whatever changed it.
   */
  sweep(owner?: string): Promise<ReadonlyArray<{ readonly owner: string; readonly id: string }>>
  close(): Promise<void>
}

interface JournalChange {
  readonly owner: string
  readonly id: string
}

const PAGE_SIZE = 100
const MASTER_KEY_BYTES = 32
const TOMBSTONE: SyncValue = { dream: null, recording: null, wiped: true }
const PURGED: Lifecycle = { purged: true }

const statements = [
  ...trainingTables,
  "create table if not exists journal_change (seq integer primary key autoincrement, owner text not null, id text not null)",
  "create table if not exists journal_version (owner text not null, id text not null, version integer not null, change integer not null, ready integer not null, value blob not null, conflicts blob not null, life blob, primary key (owner, id, version))",
  "create table if not exists journal_head (owner text not null, id text not null, version integer not null, change integer not null, primary key (owner, id))",
  "create index if not exists journal_version_order on journal_version (owner, change)",
  "create index if not exists journal_head_order on journal_head (owner, change)",
  "create table if not exists journal_receipt (owner text not null, operation text not null, id text not null, fingerprint text not null, result blob not null, primary key (owner, operation))",
  "create index if not exists journal_receipt_entry on journal_receipt (owner, id)",
  "create table if not exists journal_policy (owner text primary key, revision integer not null, policy blob not null)"
] as const

/** What the database and a transaction handle both offer. */
interface Executor {
  get(sql: string, ...params: unknown[]): Promise<any>
  all(sql: string, ...params: unknown[]): Promise<any[]>
  run(sql: string, ...params: unknown[]): Promise<{ changes: number; lastInsertRowid: number }>
}

interface Stored {
  readonly value: SyncValue
  readonly conflicts: ReadonlyArray<SyncValue>
  readonly ready: boolean
  readonly life: JournalLife
}

/** An entry as devices see it: ended content left out and its lifecycle decided for now. */
interface Shown {
  readonly value: SyncValue
  readonly conflicts: ReadonlyArray<SyncValue>
  readonly ready: boolean
  readonly life: JournalLife
}

/** What a preview's token covers: every entry with an anchored date, at its current version. */
interface Anchored {
  readonly id: string
  readonly version: number
  readonly publishedAt: number | null
  readonly approvedAt: number | null
}

const valueAad = (owner: string, id: string, version: number): ReadonlyArray<string> => ["journal:value", owner, id, String(version)]
const proposalsAad = (owner: string, id: string, version: number): ReadonlyArray<string> => ["journal:proposals", owner, id, String(version)]
const lifeAad = (owner: string, id: string, version: number): ReadonlyArray<string> => ["journal:life", owner, id, String(version)]
const receiptAad = (owner: string, operation: string): ReadonlyArray<string> => ["journal:receipt", owner, operation]
const policyAad = (owner: string): ReadonlyArray<string> => ["journal:policy", owner]

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const present = (row: unknown): boolean => row !== null && row !== undefined

const checkOwner = (owner: unknown): string => {
  if (!Schema.is(OwnerIdSchema)(owner)) throw journalConflict()
  return owner
}

const checkId = (id: unknown): string => {
  if (typeof id !== "string" || id.length === 0 || id.length > 64) throw journalConflict()
  return id
}

const checkCount = (count: unknown): number => {
  if (!Number.isInteger(count) || (count as number) < 0) throw journalConflict()
  return count as number
}

/**
 * Opens the journal at `path` under the server's 32-byte master `key`,
 * creating the file and its tables when they are not there yet.
 */
export const openJournal = async (path: string, key: Uint8Array): Promise<Journal> => {
  if (!(key instanceof Uint8Array) || key.byteLength !== MASTER_KEY_BYTES) throw journalConflict()
  // A copy, so a caller reusing its buffer cannot change what sealed data is read with.
  const master = Buffer.from(key)
  const trainer = trainingStore(master)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = await connect(path)
  for (const statement of statements) await db.exec(statement)
  // A file opened before lifecycles existed gains the column; its versions read as having none.
  const columns = await db.all("pragma table_info(journal_version)")
  if (!columns.some((column) => column.name === "life")) await db.exec("alter table journal_version add column life blob")

  const seal = (aad: ReadonlyArray<string>, plain: unknown): Buffer => Buffer.from(journalSeal(master, aad, plain))
  const transaction = <T>(work: (txn: Transaction) => Promise<T>): Promise<T> =>
    db.transactionAsync((txn: Transaction): Promise<T> => work(txn)).immediate()

  const readLife = (owner: string, id: string, version: number, sealed: unknown): JournalLife =>
    present(sealed) ? journalOpen<JournalLife>(master, lifeAad(owner, id, version), sealed) : journalNoLife()

  const readStored = async (db: Executor, owner: string, id: string, version: number): Promise<Stored | null> => {
    const row = await db.get(
      "select ready, value, conflicts, life from journal_version where owner = ? and id = ? and version = ?",
      owner, id, version
    )
    if (!present(row)) return null
    return {
      ready: Number(row.ready) === 1,
      value: journalOpen<SyncValue>(master, valueAad(owner, id, version), row.value),
      conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(owner, id, version), row.conflicts),
      life: readLife(owner, id, version, row.life)
    }
  }

  const readHead = async (db: Executor, owner: string, id: string): Promise<(Stored & { readonly version: number }) | null> => {
    const row = await db.get(
      "select v.version, v.ready, v.value, v.conflicts, v.life from journal_head h join journal_version v on v.owner = h.owner and v.id = h.id and v.version = h.version where h.owner = ? and h.id = ?",
      owner, id
    )
    if (!present(row)) return null
    const version = Number(row.version)
    return {
      version,
      ready: Number(row.ready) === 1,
      value: journalOpen<SyncValue>(master, valueAad(owner, id, version), row.value),
      conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(owner, id, version), row.conflicts),
      life: readLife(owner, id, version, row.life)
    }
  }

  const readPolicy = async (db: Executor, owner: string): Promise<PolicyState> => {
    const row = await db.get("select revision, policy from journal_policy where owner = ?", owner)
    if (!present(row)) return defaultSettings
    const policy = journalOpen<Policy>(master, policyAad(owner), row.policy)
    return { revision: Number(row.revision), policy: Schema.is(Policy)(policy) ? policy : defaultPolicy }
  }

  /**
   * Decides the entry as of now. Deadlines hold on reads even before a sweep
   * has run: audio past its end is not ready, text past its end is not shown.
   */
  const shown = (stored: Stored, now: number, policy: Policy): Shown => {
    const analysisUntil = stored.value.recording?.analysisUntil
    const visible = (value: SyncValue) => {
      const bounded = value.recording && analysisUntil !== undefined
        ? { ...value, recording: { ...value.recording, analysisUntil: Math.min(analysisUntil, value.recording.analysisUntil ?? Infinity) } }
        : value
      const current = journalCurrent(journalSettled(bounded, stored.life, policy), now, policy)
      return stored.life.aiExpired ? journalWithoutEnded(current, true, now, policy) : current
    }
    const value = visible(stored.value)
    const life: JournalLife = {
      ...stored.life,
      audioExpired: stored.life.audioExpired || journalAudioEnded(stored.life, policy, now),
      ...(analysisUntil !== undefined && analysisUntil <= now ? { analysisExpired: true } : {}),
      aiExpired: stored.life.aiExpired || (stored.life.approvedUntil !== undefined && stored.life.approvedUntil <= now) ||
        (stored.value.dream?.voice !== undefined && value.dream?.voice === undefined)
    }
    return {
      value,
      conflicts: stored.conflicts.map(visible),
      ready: stored.ready && !life.audioExpired && !life.purged,
      life
    }
  }

  const record = (id: string, version: number, view: Shown, policy: Policy): SyncRecord =>
    journalRecordOf(id, version, view.ready, view.conflicts, view.value, view.life, policy)

  const writeVersion = async (
    txn: Transaction,
    owner: string,
    id: string,
    version: number,
    ready: boolean,
    value: SyncValue,
    conflicts: ReadonlyArray<SyncValue>,
    life: JournalLife
  ): Promise<void> => {
    const change = await txn.run("insert into journal_change (owner, id) values (?, ?)", owner, id)
    const seq = Number(change.lastInsertRowid)
    await txn.run(
      "insert into journal_version (owner, id, version, change, ready, value, conflicts, life) values (?, ?, ?, ?, ?, ?, ?, ?)",
      owner, id, version, seq, ready ? 1 : 0,
      seal(valueAad(owner, id, version), value),
      seal(proposalsAad(owner, id, version), conflicts),
      seal(lifeAad(owner, id, version), life)
    )
    await txn.run(
      "insert into journal_head (owner, id, version, change) values (?, ?, ?, ?) on conflict (owner, id) do update set version = excluded.version, change = excluded.change",
      owner, id, version, seq
    )
  }

  /** Rewrites an older version in place; its readiness changes only when told. */
  const rewriteVersion = async (
    txn: Transaction,
    owner: string,
    id: string,
    version: number,
    value: SyncValue,
    conflicts: ReadonlyArray<SyncValue>,
    life: JournalLife,
    ready?: boolean
  ): Promise<void> => {
    await txn.run(
      "update journal_version set value = ?, conflicts = ?, life = ?, ready = case when ? then 0 else ready end where owner = ? and id = ? and version = ?",
      seal(valueAad(owner, id, version), value),
      seal(proposalsAad(owner, id, version), conflicts),
      seal(lifeAad(owner, id, version), life),
      ready === false ? 1 : 0,
      owner, id, version
    )
  }

  /** Older versions and receipts of one entry, each opened with its own keys. */
  const olderVersions = async (txn: Transaction, owner: string, id: string, below: number) => {
    const rows = await txn.all(
      "select version, value, conflicts, life from journal_version where owner = ? and id = ? and version < ?",
      owner, id, below
    )
    return rows.map((row) => {
      const version = Number(row.version)
      return {
        version,
        value: journalOpen<SyncValue>(master, valueAad(owner, id, version), row.value),
        conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(owner, id, version), row.conflicts),
        life: readLife(owner, id, version, row.life)
      }
    })
  }

  const olderReceipts = async (txn: Transaction, owner: string, id: string) => {
    const rows = await txn.all("select operation, result from journal_receipt where owner = ? and id = ?", owner, id)
    return rows.map((row) => ({
      operation: String(row.operation),
      stored: journalOpen<SyncRecord>(master, receiptAad(owner, String(row.operation)), row.result)
    }))
  }

  const writeReceipt = (txn: Transaction, owner: string, operation: string, stored: SyncRecord): Promise<unknown> =>
    txn.run(
      "update journal_receipt set result = ? where owner = ? and operation = ?",
      seal(receiptAad(owner, operation), stored), owner, operation
    )

  /**
   * After a wipe no earlier version or receipt remembers the recording: each
   * keeps only the irreversible fence. Unrelated typed text is left as it is.
   */
  const forgetRecording = async (txn: Transaction, owner: string, id: string, below: number): Promise<void> => {
    for (const row of await olderVersions(txn, owner, id, below)) {
      const forgotten = journalPurgedConflicts(row.conflicts)
      if (row.value.recording === null && forgotten.length === row.conflicts.length) continue
      await rewriteVersion(txn, owner, id, row.version, journalPurged(row.value), forgotten, row.life, false)
    }
    for (const { operation, stored } of await olderReceipts(txn, owner, id)) {
      const conflicts = journalPurgedConflicts(stored.conflicts)
      if (stored.recording === null && conflicts.length === stored.conflicts.length) continue
      const forgotten: SyncRecord = stored.recording === null
        ? { ...stored, conflicts }
        : { ...stored, dream: null, recording: null, wiped: true, ready: false, conflicts }
      await writeReceipt(txn, owner, operation, forgotten)
    }
  }

  /** Takes ended machine text out of every older version and receipt of the entry. */
  const forgetEndedText = async (
    txn: Transaction,
    owner: string,
    id: string,
    below: number,
    aiEnded: boolean,
    now: number,
    policy: Policy,
    analysisEnded = false
  ): Promise<void> => {
    const clean = (value: SyncValue) => {
      const current = journalWithoutEnded(value, aiEnded, now, policy)
      if (!analysisEnded || !current.recording) return current
      return { ...current, recording: { ...current.recording, transcript: "", tone: "", toneApproved: false } }
    }
    for (const row of await olderVersions(txn, owner, id, below)) {
      const cleaned = clean(row.value)
      const proposals = row.conflicts.map(clean)
      if (same(cleaned, row.value) && same(proposals, row.conflicts)) continue
      await rewriteVersion(txn, owner, id, row.version, cleaned, proposals, { ...row.life, aiExpired: row.life.aiExpired || aiEnded })
    }
    for (const { operation, stored } of await olderReceipts(txn, owner, id)) {
      const cleaned = clean(stored)
      const conflicts = stored.conflicts.map(clean)
      if (same(cleaned.dream, stored.dream) && same(cleaned.recording, stored.recording) && same(conflicts, stored.conflicts)) continue
      const life: Lifecycle | undefined = aiEnded ? { ...stored.life, aiExpired: true } : stored.life
      await writeReceipt(txn, owner, operation, {
        ...stored,
        dream: cleaned.dream,
        recording: cleaned.recording,
        conflicts,
        ready: cleaned.recording === null || cleaned.wiped ? false : stored.ready,
        ...(life === undefined ? {} : { life })
      })
    }
  }

  /** A deleted entry: every version, proposal and receipt gives up its content and keeps only the marker. */
  const forgetEntry = async (txn: Transaction, owner: string, id: string, below: number): Promise<void> => {
    await trainer.forgetDream(txn, owner, id)
    for (const row of await olderVersions(txn, owner, id, below)) {
      await rewriteVersion(txn, owner, id, row.version, TOMBSTONE, [], journalPurgedLife(), false)
    }
    for (const { operation, stored } of await olderReceipts(txn, owner, id)) {
      await writeReceipt(txn, owner, operation, { ...stored, dream: null, recording: null, wiped: true, ready: false, conflicts: [], life: PURGED })
    }
  }

  /** Every current entry of the account. */
  const scan = async (db: Executor, owner: string): Promise<ReadonlyArray<Stored & { readonly id: string; readonly version: number }>> => {
    const rows = await db.all("select id from journal_head where owner = ? order by id", owner)
    const heads: Array<Stored & { readonly id: string; readonly version: number }> = []
    for (const row of rows) {
      const head = await readHead(db, owner, String(row.id))
      if (head !== null) heads.push({ ...head, id: String(row.id) })
    }
    return heads
  }

  const anchoredOf = (heads: ReadonlyArray<{ readonly id: string; readonly version: number; readonly life: JournalLife }>): ReadonlyArray<Anchored> =>
    heads
      .filter((head) => head.life.publishedAt !== null || head.life.approvedAt !== null)
      .map((head) => ({ id: head.id, version: head.version, publishedAt: head.life.publishedAt, approvedAt: head.life.approvedAt }))

  /** The token names the account, the revision it was shown at, the policy it was shown for and the entries it would touch. */
  const tokenFor = (owner: string, revision: number, policy: PolicyChange, anchored: ReadonlyArray<Anchored>): string =>
    createHmac("sha256", master)
      .update(JSON.stringify({ owner, revision, policy: Schema.encodeSync(PolicyChange)(policy), anchored }))
      .digest("hex")

  const changes = async (owner: string, after: number, epoch?: string, resume?: SyncWindow): Promise<ChangePage> => {
    const account = checkOwner(owner)
    const from = checkCount(after)
    const now = Date.now()
    const state = await readPolicy(db, account)
    const upper = resume?.upper ?? Number((await db.get(
      "select coalesce(max(change),0) as last from journal_head where owner = ?", account
    )).last)
    const expiresAt = resume?.expiresAt ?? now + 5 * 60_000
    const token = (cursor: number) => createHmac("sha256", master)
      .update(JSON.stringify(["sync-window", account, epoch, upper, expiresAt, cursor])).digest("hex")
    if (resume && (now >= expiresAt || from > upper || token(from) !== resume.token)) throw journalConflict()

    // A concurrent edit can move a head beyond the cut. For continuations
    // use its revision as of the cut, still subject to current redactions.
    const heads = resume ? await db.all(
      `select id, version, change from journal_version v
       where owner = ? and change > ? and change <= ? and not exists (
          select 1 from journal_version n where n.owner = v.owner and n.id = v.id
          and n.version > v.version and n.change <= ?
       ) order by change limit ?`,
      account, from, upper, upper, PAGE_SIZE + 1
    ) : await db.all(
      "select id, version, change from journal_head where owner = ? and change > ? and change <= ? order by change limit ?",
      account, from, upper, PAGE_SIZE + 1
    )
    const page = heads.slice(0, PAGE_SIZE)
    const records: Array<SyncRecord> = []
    let cursor = from
    for (const head of page) {
      const stored = await readStored(db, account, String(head.id), Number(head.version))
      if (stored === null) throw journalConflict()
      records.push(record(String(head.id), Number(head.version), shown(stored, now, state.policy), state.policy))
      cursor = Number(head.change)
    }
    // The policy rides with every page, so a device always knows the deadlines its copies are held to.
    const more = heads.length > PAGE_SIZE
    if (!more) cursor = upper
    return { serverNow: Date.now(), cursor, more, records, settings: state,
      ...(epoch === undefined ? {} : { epoch, window: { upper, expiresAt, token: token(cursor) } }) }
  }

  const apply = async (owner: string, op: SyncOperation): Promise<SyncRecord> => {
    const account = checkOwner(owner)
    if (!journalAccepts(op)) throw journalConflict()
    // The schema's field order makes the fingerprint the same for the same operation.
    const fingerprint = createHash("sha256").update(JSON.stringify(Schema.encodeSync(SyncOperation)(op))).digest("hex")
    const now = Date.now()
    return transaction(async (txn) => {
      const replay = await txn.get(
        "select fingerprint, result from journal_receipt where owner = ? and operation = ?",
        account, op.operationId
      )
      // The same mutation asks for its first answer; a different one under the same id is refused.
      if (present(replay)) {
        if (replay.fingerprint !== fingerprint) throw journalConflict()
        return journalOpen<SyncRecord>(master, receiptAad(account, op.operationId), replay.result)
      }

      const state = await readPolicy(txn, account)
      const head = await readHead(txn, account, op.id)
      // An approval leaning on defaults of an older policy needs a fresh
      // decision; nothing here is written and no other entry is held up.
      if (journalStaleApproval(op, head, state)) throw journalConflict()
      const policy = state.policy
      const base = head === null || op.base === 0 ? null : (await readStored(txn, account, op.id, op.base))?.value ?? null
      const outcome = journalMerge(head, base, op, now, policy)
      let answer: SyncRecord
      if (outcome.purge && head !== null) {
        const version = head.version + 1
        await writeVersion(txn, account, op.id, version, false, TOMBSTONE, [], outcome.life)
        await forgetEntry(txn, account, op.id, version)
        answer = journalRecordOf(op.id, version, false, [], TOMBSTONE, outcome.life, policy)
      } else if (head !== null && outcome.unchanged) {
        answer = record(op.id, head.version, shown({ ...head, value: outcome.value, conflicts: outcome.conflicts }, now, policy), policy)
      } else {
        const version = (head?.version ?? 0) + 1
        // Readiness outlives later edits of the same recording and ends with its audio.
        const ready = !outcome.wipe && !outcome.life.audioExpired && !outcome.life.purged && (head?.ready ?? false)
        await writeVersion(txn, account, op.id, version, ready, outcome.value, outcome.conflicts, outcome.life)
        if (outcome.wipe) await forgetRecording(txn, account, op.id, version)
        if (outcome.life.aiExpired) await forgetEndedText(txn, account, op.id, version, true, now, policy)
        answer = journalRecordOf(op.id, version, ready, outcome.conflicts, outcome.value, outcome.life, policy)
      }
      await txn.run(
        "insert into journal_receipt (owner, operation, id, fingerprint, result) values (?, ?, ?, ?, ?)",
        account, op.operationId, op.id, fingerprint, seal(receiptAad(account, op.operationId), answer)
      )
      return answer
    })
  }

  const get = async (owner: string, id: string): Promise<SyncRecord | null> => {
    const account = checkOwner(owner)
    const entry = checkId(id)
    const head = await readHead(db, account, entry)
    if (head === null) return null
    const policy = (await readPolicy(db, account)).policy
    return record(entry, head.version, shown(head, Date.now(), policy), policy)
  }

  // Check identity without asking the client for a second copy of the
  // original payload. A later expiry, wipe or edit always wins on replay.
  const receipt = async (owner: string, id: string, operationId: string): Promise<OperationReceipt> => {
    const row = await db.get(
      "select id, result from journal_receipt where owner = ? and operation = ?",
      checkOwner(owner), checkId(operationId)
    )
    if (!present(row)) return { state: "missing" }
    if (row.id !== checkId(id)) throw journalConflict()
    const original = journalOpen<SyncRecord>(master, receiptAad(owner, operationId), row.result)
    const head = await get(owner, id)
    if (!head || head.version < original.version) throw journalConflict()
    return { state: head.version === original.version ? "committed" : "superseded", record: head }
  }

  const history = async (owner: string, id: string): Promise<ReadonlyArray<SyncRecord>> => {
    const account = checkOwner(owner)
    const entry = checkId(id)
    const policy = (await readPolicy(db, account)).policy
    const head = await readHead(db, account, entry)
    // While an entry is in the trash only the trash item is offered, not its earlier versions.
    if (head === null || head.life.trash !== null || head.life.purged) return []
    const rows = await db.all(
      "select version, ready, value, conflicts, life from journal_version where owner = ? and id = ? order by version desc",
      account, entry
    )
    const now = Date.now()
    return rows.map((row) => {
      const version = Number(row.version)
      const stored: Stored = {
        ready: Number(row.ready) === 1,
        value: journalOpen<SyncValue>(master, valueAad(account, entry, version), row.value),
        conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(account, entry, version), row.conflicts),
        life: readLife(account, entry, version, row.life)
      }
      return record(entry, version, shown(stored, now, policy), policy)
    })
  }

  const publish = async (owner: string, id: string): Promise<SyncRecord> => {
    const account = checkOwner(owner)
    const entry = checkId(id)
    return transaction(async (txn) => {
      const now = Date.now()
      const policy = (await readPolicy(txn, account)).policy
      const head = await readHead(txn, account, entry)
      // Only a kept recording whose audio is still there can become ready.
      if (head === null || head.value.recording === null || head.value.wiped || head.life.purged) throw journalConflict()
      // Audio whose end has come, or is already due, is never published again.
      if (journalAudioEnded(head.life, policy, now)) throw journalConflict()
      const view = shown(head, now, policy)
      if (head.ready) return record(entry, head.version, view, policy)
      // First publication is the anchor cloud audio days count from.
      const life: JournalLife = { ...head.life, publishedAt: head.life.publishedAt ?? now }
      const version = head.version + 1
      await writeVersion(txn, account, entry, version, true, view.value, view.conflicts, life)
      return journalRecordOf(entry, version, true, view.conflicts, view.value, life, policy)
    })
  }

  const settings = async (owner: string): Promise<PolicyState> => readPolicy(db, checkOwner(owner))

  const preview = async (owner: string, policy: PolicyChange): Promise<PolicyPreview> => {
    const account = checkOwner(owner)
    if (!Schema.is(PolicyChange)(policy)) throw journalConflict()
    const now = Date.now()
    const state = await readPolicy(db, account)
    const heads = await scan(db, account)
    let audioCount = 0
    let aiCount = 0
    let audioDue = 0
    let aiDue = 0
    let nextAudioAt = 0
    let nextAiAt = 0
    const impacts: ExpiryImpact[] = []
    const soonest = (soFar: number, at: number): number => (soFar === 0 ? at : Math.min(soFar, at))
    for (const head of heads) {
      if (head.life.purged) continue
      if (head.value.recording && head.life.publishedAt !== null && !head.life.audioExpired) {
        audioCount += 1
        if (policy.audioDays > 0) {
          const at = head.life.publishedAt + policy.audioDays * DAY_MS
          impacts.push({ kind: "audio", createdAt: head.value.recording.createdAt, expiresAt: at, due: at <= now, lastField: false })
          if (at <= now) audioDue += 1
          else nextAudioAt = soonest(nextAudioAt, at)
        }
      }
      if (policy.applyExisting && head.life.approvedAt !== null && !head.life.aiExpired && head.value.dream?.voice) {
        aiCount += 1
        const at = head.life.approvedAt + policy.aiDays * DAY_MS
        const kind = policy.aiScope
        if (at === head.life.approvedUntil && kind === head.life.scope) continue
        const dream = head.value.dream
        impacts.push({ id: head.id, kind, createdAt: dream.createdAt, expiresAt: at, due: at <= now, lastField: !dream.text.trim() && !dream.tags.length })
        if (at <= now) aiDue += 1
        else nextAiAt = soonest(nextAiAt, at)
      }
    }
    return {
      revision: state.revision,
      policy,
      token: tokenFor(account, state.revision, policy, anchoredOf(heads)),
      impacts: impacts.sort((a, b) => a.expiresAt - b.expiresAt),
      impactCount: impacts.length,
      lastFieldsDue: impacts.filter(item => item.lastField && item.due).length,
      audioCount,
      aiCount,
      audioDue,
      aiDue,
      nextAudioAt,
      nextAiAt
    }
  }

  /**
   * Applies one policy's deadlines to every current entry of the account.
   * Each entry that changes gets a new version, so devices hear of it.
   */
  const enforce = async (
    txn: Transaction,
    owner: string,
    policy: Policy,
    now: number,
    changed: Array<JournalChange>,
    previous?: Policy,
    applyExisting = false
  ): Promise<void> => {
    for (const head of await scan(txn, owner)) {
      const { id, life } = head
      if (life.purged) continue
      if (life.trash && life.trash.purgeAt <= now) {
        const version = head.version + 1
        await writeVersion(txn, owner, id, version, false, TOMBSTONE, [], journalPurgedLife())
        await forgetEntry(txn, owner, id, version)
        changed.push({ owner, id })
        continue
      }
      // Being in trash never pauses other deadlines. Legacy audio lacked a
      // publication timestamp, so its first observed verified state anchors it.
      let next = journalAnchor(head.value, life, now)
      if (head.ready && head.value.recording && next.publishedAt === null) next = { ...next, publishedAt: now }
      if (next.approvedAt !== null && !next.aiExpired && previous) {
        next = applyExisting
          ? { ...next, approvedUntil: next.approvedAt + policy.aiDays * DAY_MS, scope: policy.aiScope }
          : { ...next, scope: next.scope ?? previous.aiScope }
      }
      const view = shown({ ...head, life: next }, now, policy)
      const deadlineChanged = previous && previous.audioDays !== policy.audioDays && !!head.value.recording && !life.audioExpired
      // Only a difference from what is stored writes a version; a settled entry stays as it is.
      if (!deadlineChanged && same(view.life, life) && same(view.value, head.value) && same(view.conflicts, head.conflicts)) continue
      const temporary = view.life.analysisExpired && !life.analysisExpired
      const version = head.version + 1
      await writeVersion(txn, owner, id, version, view.ready, view.value, view.conflicts, view.life)
      if (view.life.aiExpired || temporary) await forgetEndedText(txn, owner, id, version, view.life.aiExpired, now, policy, temporary)
      changed.push({ owner, id })
    }
  }

  const training = (owner: string) => trainer.list(db, checkOwner(owner))
  const practice = (owner: string, edit: TrainingEdit) => transaction(async tx => {
    const account = checkOwner(owner)
    const linked = edit.item.dreamId ? await readHead(tx, owner, edit.item.dreamId) : null
    // An offline dream can still be on its way. The caller retries after sync.
    if (edit.item.dreamId && !linked && !edit.item.deleted) throw journalConflict()
    return trainer.apply(tx, account, edit, !!linked?.life.purged)
  })

  const owners = async () => (await db.all("select owner from journal_head union select owner from journal_policy union select owner from journal_training"))
    .map(row => checkOwner(row.owner))

  const forgetOwner = (owner: string) => transaction(async txn => {
    const account = checkOwner(owner)
    for (const table of ["journal_receipt", "journal_version", "journal_head", "journal_change", "journal_policy", "journal_training", "journal_training_ops"]) {
      await txn.run("delete from " + table + " where owner = ?", account)
    }
  })

  const sweep = async (owner?: string): Promise<ReadonlyArray<JournalChange>> => {
    const accounts = owner === undefined ? await owners() : [checkOwner(owner)]
    const changed: Array<JournalChange> = []
    for (const account of accounts) {
      await transaction(async (txn) => {
        await enforce(txn, account, (await readPolicy(txn, account)).policy, Date.now(), changed)
      })
    }
    return changed
  }

  const configure = async (owner: string, shown: PolicyPreview): Promise<PolicyState> => {
    const account = checkOwner(owner)
    if (!Schema.is(PolicyPreview)(shown)) throw journalConflict()
    return transaction(async (txn) => {
      const now = Date.now()
      const current = await readPolicy(txn, account)
      // A preview of another revision, or of entries that have changed since, settles nothing.
      if (shown.revision !== current.revision || shown.token !== tokenFor(account, current.revision, shown.policy, anchoredOf(await scan(txn, account)))) {
        throw journalConflict()
      }
      // Whatever ended under the outgoing policy ends for good before a longer deadline could revive it.
      await enforce(txn, account, current.policy, now, [])
      const { applyExisting, ...policy } = shown.policy
      const next: PolicyState = { revision: current.revision + 1, policy }
      await txn.run(
        "insert into journal_policy (owner, revision, policy) values (?, ?, ?) on conflict (owner) do update set revision = excluded.revision, policy = excluded.policy",
        account, next.revision, seal(policyAad(account), next.policy)
      )
      await enforce(txn, account, next.policy, now, [], current.policy, applyExisting)
      return next
    })
  }

  return {
    snapshots: snapshotStore(db), owners, forgetOwner, training, practice, changes, apply, receipt, get, history, publish, settings, preview, configure, sweep, close: () => db.close()
  }
}
