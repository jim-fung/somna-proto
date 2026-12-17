import { connect, type Transaction } from "@tursodatabase/database"
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Schema } from "effect"
import { OwnerIdSchema } from "../../../../packages/domain/src/dream.ts"
import { ChangePage, SyncOperation, type SyncRecord, type SyncValue } from "../../../../packages/domain/src/sync.ts"
import { journalConflict, journalOpen, journalSeal } from "./journalCrypto.ts"
import {
  journalAccepts,
  journalCurrent,
  journalMerge,
  journalPurged,
  journalPurgedConflicts,
  journalRecordOf,
  type JournalHead
} from "./journalMerge.ts"

/**
 * The server journal: one Turso file per server, separate from the account
 * database. Every accepted operation writes its new version, its receipt and
 * its change number in one transaction. Values, proposals and receipts are
 * sealed at rest; only opaque ids, versions and numbers are readable in the
 * file. The one failure is Error("conflict"); nothing is logged.
 *
 * The caller serializes calls to one journal.
 */
export interface Journal {
  /** Current records changed after `after`, oldest change first. `cursor` resumes the read. */
  changes(owner: string, after: number): Promise<ChangePage>
  /** Applies one operation. A repeated operation id returns its first answer. */
  apply(owner: string, op: SyncOperation): Promise<SyncRecord>
  get(owner: string, id: string): Promise<SyncRecord | null>
  /** Every version of one entry, newest first. */
  history(owner: string, id: string): Promise<readonly SyncRecord[]>
  /** Marks a kept recording's audio as verified. Refuses anything else; repeating it changes nothing. */
  publish(owner: string, id: string): Promise<SyncRecord>
  close(): Promise<void>
}

const PAGE_SIZE = 100
const MASTER_KEY_BYTES = 32

const statements = [
  "create table if not exists journal_change (seq integer primary key autoincrement, owner text not null, id text not null)",
  "create table if not exists journal_version (owner text not null, id text not null, version integer not null, change integer not null, ready integer not null, value blob not null, conflicts blob not null, primary key (owner, id, version))",
  "create table if not exists journal_head (owner text not null, id text not null, version integer not null, change integer not null, primary key (owner, id))",
  "create index if not exists journal_head_order on journal_head (owner, change)",
  "create table if not exists journal_receipt (owner text not null, operation text not null, id text not null, fingerprint text not null, result blob not null, primary key (owner, operation))",
  "create index if not exists journal_receipt_entry on journal_receipt (owner, id)"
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
}

const valueAad = (owner: string, id: string, version: number): ReadonlyArray<string> => ["journal:value", owner, id, String(version)]
const proposalsAad = (owner: string, id: string, version: number): ReadonlyArray<string> => ["journal:proposals", owner, id, String(version)]
const receiptAad = (owner: string, operation: string): ReadonlyArray<string> => ["journal:receipt", owner, operation]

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
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = await connect(path)
  for (const statement of statements) await db.exec(statement)

  const seal = (aad: ReadonlyArray<string>, plain: unknown): Buffer => Buffer.from(journalSeal(master, aad, plain))
  const transaction = <T>(work: (txn: Transaction) => Promise<T>): Promise<T> =>
    db.transactionAsync((txn: Transaction): Promise<T> => work(txn)).immediate()

  const readStored = async (db: Executor, owner: string, id: string, version: number): Promise<Stored | null> => {
    const row = await db.get(
      "select ready, value, conflicts from journal_version where owner = ? and id = ? and version = ?",
      owner, id, version
    )
    if (row === null || row === undefined) return null
    return {
      ready: Number(row.ready) === 1,
      value: journalOpen<SyncValue>(master, valueAad(owner, id, version), row.value),
      conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(owner, id, version), row.conflicts)
    }
  }

  const readHead = async (db: Executor, owner: string, id: string): Promise<(Stored & { readonly version: number }) | null> => {
    const row = await db.get(
      "select v.version, v.ready, v.value, v.conflicts from journal_head h join journal_version v on v.owner = h.owner and v.id = h.id and v.version = h.version where h.owner = ? and h.id = ?",
      owner, id
    )
    if (row === null || row === undefined) return null
    const version = Number(row.version)
    return {
      version,
      ready: Number(row.ready) === 1,
      value: journalOpen<SyncValue>(master, valueAad(owner, id, version), row.value),
      conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(owner, id, version), row.conflicts)
    }
  }

  /** Machine suggestions are left out of everything a client is shown once their deadline passes. */
  const shown = (stored: Stored, now: number): { readonly value: SyncValue; readonly conflicts: ReadonlyArray<SyncValue> } => ({
    value: journalCurrent(stored.value, now),
    conflicts: stored.conflicts.map((proposal) => journalCurrent(proposal, now))
  })

  const writeVersion = async (
    txn: Transaction,
    owner: string,
    id: string,
    version: number,
    ready: boolean,
    value: SyncValue,
    conflicts: ReadonlyArray<SyncValue>
  ): Promise<void> => {
    const change = await txn.run("insert into journal_change (owner, id) values (?, ?)", owner, id)
    const seq = Number(change.lastInsertRowid)
    await txn.run(
      "insert into journal_version (owner, id, version, change, ready, value, conflicts) values (?, ?, ?, ?, ?, ?, ?)",
      owner, id, version, seq, ready ? 1 : 0,
      seal(valueAad(owner, id, version), value),
      seal(proposalsAad(owner, id, version), conflicts)
    )
    await txn.run(
      "insert into journal_head (owner, id, version, change) values (?, ?, ?, ?) on conflict (owner, id) do update set version = excluded.version, change = excluded.change",
      owner, id, version, seq
    )
  }

  /**
   * After a wipe no earlier version or receipt remembers the recording: each
   * keeps only the irreversible fence. Unrelated typed text is left as it is.
   */
  const forgetRecording = async (txn: Transaction, owner: string, id: string, below: number): Promise<void> => {
    const versions = await txn.all(
      "select version, value, conflicts from journal_version where owner = ? and id = ? and version < ?",
      owner, id, below
    )
    for (const row of versions) {
      const version = Number(row.version)
      const value = journalOpen<SyncValue>(master, valueAad(owner, id, version), row.value)
      const conflicts = journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(owner, id, version), row.conflicts)
      const forgotten = journalPurgedConflicts(conflicts)
      if (value.recording === null && forgotten.length === conflicts.length) continue
      await txn.run(
        "update journal_version set ready = 0, value = ?, conflicts = ? where owner = ? and id = ? and version = ?",
        seal(valueAad(owner, id, version), journalPurged(value)),
        seal(proposalsAad(owner, id, version), forgotten),
        owner, id, version
      )
    }
    const receipts = await txn.all("select operation, result from journal_receipt where owner = ? and id = ?", owner, id)
    for (const row of receipts) {
      const aad = receiptAad(owner, String(row.operation))
      const record = journalOpen<SyncRecord>(master, aad, row.result)
      const conflicts = journalPurgedConflicts(record.conflicts)
      if (record.recording === null && conflicts.length === record.conflicts.length) continue
      const forgotten: SyncRecord = record.recording === null
        ? { ...record, conflicts }
        : { ...record, dream: null, recording: null, wiped: true, ready: false, conflicts }
      await txn.run("update journal_receipt set result = ? where owner = ? and operation = ?", seal(aad, forgotten), owner, String(row.operation))
    }
  }

  const changes = async (owner: string, after: number): Promise<ChangePage> => {
    const account = checkOwner(owner)
    const from = checkCount(after)
    const heads = await db.all(
      "select id, version, change from journal_head where owner = ? and change > ? order by change limit ?",
      account, from, PAGE_SIZE + 1
    )
    const page = heads.slice(0, PAGE_SIZE)
    const now = Date.now()
    const records: Array<SyncRecord> = []
    let cursor = from
    for (const head of page) {
      const stored = await readStored(db, account, String(head.id), Number(head.version))
      if (stored === null) throw journalConflict()
      const visible = shown(stored, now)
      records.push(journalRecordOf(String(head.id), Number(head.version), stored.ready, visible.conflicts, visible.value))
      cursor = Number(head.change)
    }
    return { cursor, more: heads.length > PAGE_SIZE, records }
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
      if (replay !== null && replay !== undefined) {
        if (replay.fingerprint !== fingerprint) throw journalConflict()
        return journalOpen<SyncRecord>(master, receiptAad(account, op.operationId), replay.result)
      }

      const head = await readHead(txn, account, op.id)
      const base = head === null || op.base === 0 ? null : (await readStored(txn, account, op.id, op.base))?.value ?? null
      const outcome = journalMerge(head, base, op, now)
      let record: SyncRecord
      if (head !== null && outcome.unchanged) {
        record = journalRecordOf(op.id, head.version, head.ready, outcome.conflicts, outcome.value)
      } else {
        const version = (head?.version ?? 0) + 1
        // Readiness outlives later edits of the same recording and ends with its audio.
        const ready = !outcome.wipe && (head?.ready ?? false)
        await writeVersion(txn, account, op.id, version, ready, outcome.value, outcome.conflicts)
        if (outcome.wipe) await forgetRecording(txn, account, op.id, version)
        record = journalRecordOf(op.id, version, ready, outcome.conflicts, outcome.value)
      }
      await txn.run(
        "insert into journal_receipt (owner, operation, id, fingerprint, result) values (?, ?, ?, ?, ?)",
        account, op.operationId, op.id, fingerprint, seal(receiptAad(account, op.operationId), record)
      )
      return record
    })
  }

  const get = async (owner: string, id: string): Promise<SyncRecord | null> => {
    const account = checkOwner(owner)
    const entry = checkId(id)
    const head = await readHead(db, account, entry)
    if (head === null) return null
    const visible = shown(head, Date.now())
    return journalRecordOf(entry, head.version, head.ready, visible.conflicts, visible.value)
  }

  const history = async (owner: string, id: string): Promise<ReadonlyArray<SyncRecord>> => {
    const account = checkOwner(owner)
    const entry = checkId(id)
    const rows = await db.all(
      "select version, ready, value, conflicts from journal_version where owner = ? and id = ? order by version desc",
      account, entry
    )
    const now = Date.now()
    return rows.map((row) => {
      const version = Number(row.version)
      const visible = shown({
        ready: Number(row.ready) === 1,
        value: journalOpen<SyncValue>(master, valueAad(account, entry, version), row.value),
        conflicts: journalOpen<ReadonlyArray<SyncValue>>(master, proposalsAad(account, entry, version), row.conflicts)
      }, now)
      return journalRecordOf(entry, version, Number(row.ready) === 1, visible.conflicts, visible.value)
    })
  }

  const publish = async (owner: string, id: string): Promise<SyncRecord> => {
    const account = checkOwner(owner)
    const entry = checkId(id)
    return transaction(async (txn) => {
      const head = await readHead(txn, account, entry)
      // Only a kept recording whose audio is still there can become ready.
      if (head === null || head.value.recording === null || head.value.wiped) throw journalConflict()
      if (head.ready) return journalRecordOf(entry, head.version, true, head.conflicts, head.value)
      const visible = shown(head, Date.now())
      const version = head.version + 1
      await writeVersion(txn, account, entry, version, true, visible.value, visible.conflicts)
      return journalRecordOf(entry, version, true, visible.conflicts, visible.value)
    })
  }

  return { changes, apply, get, history, publish, close: () => db.close() }
}
