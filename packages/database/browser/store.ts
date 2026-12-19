import { SqliteError, type Database } from "@tursodatabase/database-wasm"
import { DREAM_PAGE_SIZE, type Chronology } from "./protocol.ts"
import type { Dream, SaveInput } from "../../domain/src/dream.ts"
import { DAY_MS } from "../../domain/src/retention.ts"
import { JournalError } from "./errors.ts"
import { forgetContent, protectLegacyRows, readFields, seal, unseal } from "./content.ts"
import { backfill as backfillLifecycle, isSetAside, lifecycleOf, noteVoiceLife } from "./lifecycle.ts"
import * as replicaQueue from "./replicaQueue.ts"
import { checkpoint, clockUncertain, retentionNow } from "./retentionClock.ts"
import type { VoiceKeys } from "./voiceKeys.ts"

/**
 * One OPFS-backed Turso database holds every local account. Each write checks the
 * `writer_epoch` row so a connection that lost ownership cannot commit.
 */
export const DB_FILE = "somna-journal.db"

export interface Migration {
  readonly id: number
  readonly name: string
  readonly sql: string
  /** Runs inside the same transaction as the SQL, once the tables exist. */
  readonly after?: (tx: Tx) => Promise<void>
}

/** Append-only. A migration that has shipped is never edited. */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: "journal",
    sql: `
      CREATE TABLE dreams (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        text TEXT NOT NULL,
        tags TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL
      );
      CREATE INDEX dreams_owner_newest ON dreams (owner_id, created_at DESC, id);

      CREATE TABLE operations (
        owner_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        dream_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        input TEXT NOT NULL,
        text TEXT NOT NULL,
        tags TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        committed_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, operation_id)
      );
      CREATE INDEX operations_dream ON operations (dream_id, revision);

      CREATE TABLE outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        dream_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (owner_id, operation_id)
      );
      CREATE INDEX outbox_pending ON outbox (state, seq);

      CREATE TABLE meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('writer_epoch', '0');
    `,
  },
  {
    id: 2,
    name: "voice",
    sql: `
      CREATE TABLE recordings (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        mime TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        chunks INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        revision INTEGER NOT NULL,
        state TEXT NOT NULL,
        interrupted INTEGER NOT NULL,
        tags TEXT NOT NULL,
        notes TEXT NOT NULL,
        transcript TEXT NOT NULL,
        tone TEXT NOT NULL,
        tone_approved INTEGER NOT NULL,
        analysis_until INTEGER
      );
      CREATE INDEX recordings_owner ON recordings (owner_id, created_at DESC, id);

      CREATE TABLE voice_chunks (
        recording_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        data BLOB NOT NULL,
        bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (recording_id, sequence)
      );

      CREATE TABLE voice_receipts (
        owner_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        recording_id TEXT NOT NULL,
        dream_id TEXT NOT NULL,
        input TEXT NOT NULL,
        confirmed_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, operation_id)
      );

      CREATE TABLE dream_voice (
        dream_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        transcript TEXT NOT NULL,
        tone TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX dream_voice_expiry ON dream_voice (owner_id, expires_at);
    `,
  },
  {
    id: 3,
    name: "replica",
    sql: `
      CREATE TABLE replica_entities (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        version INTEGER NOT NULL,
        wiped INTEGER NOT NULL,
        ready INTEGER NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE TABLE replica_outbox (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        base INTEGER NOT NULL,
        resolve INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE TABLE replica_media (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        original INTEGER NOT NULL,
        excluded INTEGER NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE TABLE replica_conflicts (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        version INTEGER NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE TABLE replica_cursor (
        owner_id TEXT PRIMARY KEY,
        cursor INTEGER NOT NULL
      );
    `,
    after: (tx) => replicaQueue.backfill(tx),
  },
  {
    id: 4,
    name: "lifecycle",
    sql: `
      CREATE TABLE lifecycle (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        purged INTEGER NOT NULL,
        trash TEXT,
        audio_expired INTEGER NOT NULL,
        audio_expires_at INTEGER,
        ai_expired INTEGER NOT NULL,
        ai_scope TEXT,
        PRIMARY KEY (owner_id, id)
      );
      CREATE TABLE replica_actions (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        event_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE TABLE replica_settings (
        owner_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        audio_days INTEGER NOT NULL,
        ai_days INTEGER NOT NULL,
        ai_scope TEXT NOT NULL,
        backup_audio INTEGER NOT NULL
      );
      CREATE TABLE dream_voice_life (
        dream_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        scope TEXT NOT NULL,
        expired INTEGER NOT NULL
      );
    `,
    after: (tx) => backfillLifecycle(tx),
  },
  {
    id: 5,
    name: "training",
    sql: `
      CREATE TABLE training_items (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        technique TEXT,
        dream_id TEXT,
        session_id TEXT,
        outcome TEXT,
        note TEXT,
        values_json TEXT,
        frequency TEXT,
        enabled INTEGER,
        end_at INTEGER,
        deleted INTEGER NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE INDEX training_items_dream ON training_items (owner_id, dream_id);
      CREATE TABLE training_meta (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        version INTEGER NOT NULL,
        operation_id TEXT,
        base INTEGER,
        resolve INTEGER NOT NULL,
        conflict TEXT,
        PRIMARY KEY (owner_id, id)
      );
    `,
  },
  {
    id: 6,
    name: "local-content-keys",
    sql: "CREATE TABLE journal_keys (owner_id TEXT PRIMARY KEY, proof TEXT NOT NULL)",
    after: protectLegacyRows,
  },
  {
    id: 7,
    name: "pending-audio-removals",
    sql: `
      ALTER TABLE replica_entities ADD COLUMN wipe_pending INTEGER NOT NULL DEFAULT 0;
      UPDATE replica_entities SET wipe_pending = 1 WHERE wiped = 1 AND EXISTS (
        SELECT 1 FROM replica_outbox q WHERE q.owner_id = replica_entities.owner_id AND q.id = replica_entities.id
      );
    `,
  },
  {
    id: 8,
    name: "deferred-review-choices",
    sql: "ALTER TABLE recordings ADD COLUMN review TEXT NOT NULL DEFAULT ''",
  },
  {
    id: 9,
    name: "playable-recording-duration",
    sql: "ALTER TABLE recordings ADD COLUMN playable_ms INTEGER",
  },
  {
    id: 10,
    name: "resumable-recording-downloads",
    sql: "ALTER TABLE replica_media ADD COLUMN transfer TEXT",
  },
  {
    id: 11,
    name: "audio-removal-receipts",
    sql: `
      ALTER TABLE replica_entities ADD COLUMN removed_recording_at INTEGER;
      UPDATE replica_entities SET removed_recording_at = 0 WHERE wiped = 1 AND NOT EXISTS (
        SELECT 1 FROM lifecycle l WHERE l.owner_id = replica_entities.owner_id AND l.id = replica_entities.id AND l.purged = 1
      );
    `,
  },
  {
    id: 12,
    name: "approval-origin-queue",
    // Declare the new receipt format before opening the journal to writes.
    // Older shells cannot distinguish explicit choices from stale defaults.
    sql: "INSERT INTO meta (key, value) VALUES ('approval_origin_version', '2')",
  },
  {
    id: 13,
    name: "note-drafts",
    sql: `
      CREATE TABLE note_drafts (
        owner_id TEXT NOT NULL,
        id TEXT NOT NULL,
        dream_id TEXT NOT NULL,
        draft TEXT NOT NULL,
        PRIMARY KEY (owner_id, id)
      );
      CREATE INDEX note_drafts_dream ON note_drafts (owner_id, dream_id);
    `,
  },
]

interface EntryColumns {
  text: string
  tags: string
  created_at: number
  updated_at: number
  revision: number
}

interface DreamRow extends EntryColumns {
  id: string
  owner_id: string
}

export interface ReceiptRow extends EntryColumns {
  input: string
}

export interface Executor {
  get(sql: string, ...args: unknown[]): Promise<any>
  all(sql: string, ...args: unknown[]): Promise<any[]>
  run(sql: string, ...args: unknown[]): Promise<{ changes: number }>
}

export type Tx = Parameters<Parameters<Database["transactionAsync"]>[0]>[0]

const DREAM_COLUMNS = "id, owner_id, text, tags, created_at, updated_at, revision"
const RECEIPT_COLUMNS = "input, text, tags, created_at, updated_at, revision"

/** The normalized save intent a receipt answers, in one fixed shape. */
export const canonicalInput = (input: SaveInput): string =>
  JSON.stringify([input.id, input.text, input.tags, input.createdAt, input.baseRevision,
    ...(input.preserveApproval ? [input.preserveApproval.approvedAt, input.preserveApproval.expiresAt] : [])])

export function parseTags(json: string): string[] {
  const tags: unknown = JSON.parse(json)
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    throw new JournalError("storage")
  }
  return tags
}

export const toDream = (id: string, row: EntryColumns, voice?: Dream["voice"]): Dream => ({
  id,
  text: row.text,
  tags: parseTags(row.tags),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  revision: row.revision,
  ...(voice === undefined ? {} : { voice }),
})

/** An entry as it arrives from the server: the same fields, immutable. */
export interface RemoteDream {
  readonly id: string
  readonly text: string
  readonly tags: ReadonlyArray<string>
  readonly createdAt: number
  readonly updatedAt: number
  readonly voice?: {
    readonly transcript: string
    readonly tone: string
    readonly expiresAt: number
    readonly approvedAt?: number
    readonly scope?: "cloud" | "all"
  }
}

/** The entry exactly as this operation committed it, whatever was edited since. */
export function toReceipt(row: ReceiptRow): Dream {
  const input: unknown = JSON.parse(row.input)
  if (!Array.isArray(input) || typeof input[0] !== "string") throw new JournalError("storage")
  return toDream(input[0], row)
}

/**
 * The approved machine-derived fields of one entry while they last. An expiry
 * that covers every device removes them as soon as they are read. An expiry in
 * the cloud alone keeps the copy already on this phone, marked as expired so it
 * is shown but never sent again. Personal text and tags are never touched.
 */
export async function readDreamVoice(db: Executor, ownerId: string, dreamId: string, now: number): Promise<Dream["voice"] | undefined> {
  const row:
    | { transcript: string; tone: string; expires_at: number; approved_at: number | null; scope: string | null; expired: number | null }
    | undefined = await db.get(
    `SELECT v.transcript, v.tone, v.expires_at, l.approved_at, l.scope, l.expired
     FROM dream_voice v LEFT JOIN dream_voice_life l ON l.dream_id = v.dream_id WHERE v.dream_id = ? AND v.owner_id = ?`,
    dreamId, ownerId,
  )
  if (row === undefined || clockUncertain() && row.scope !== "cloud") return undefined
  if (row.expires_at <= now) {
    if (row.scope === "all") {
      await db.run("DELETE FROM dream_voice WHERE dream_id = ?", dreamId)
      await db.run("DELETE FROM dream_voice_life WHERE dream_id = ?", dreamId)
      return undefined
    }
    if (row.expired !== 1) await db.run("UPDATE dream_voice_life SET expired = 1 WHERE dream_id = ?", dreamId)
  }
  return {
    transcript: await unseal(ownerId, "dream_voice", dreamId, "transcript", row.transcript),
    tone: await unseal(ownerId, "dream_voice", dreamId, "tone", row.tone),
    expiresAt: row.expires_at,
    ...(row.expired === 1 || clockUncertain() || row.expires_at <= now ? { localOnly: true } : {}),
    ...(row.approved_at === null ? {} : { approvedAt: row.approved_at }),
    ...(row.scope === null ? {} : { scope: row.scope === "all" ? "all" : "cloud" }),
  }
}

/** Brings the approved fields of an account up to date before a list reads them. */
export async function expireDreamVoice(db: Executor, ownerId: string, now: number): Promise<void> {
  await db.run(
    "DELETE FROM dream_voice WHERE owner_id = ? AND expires_at <= ? AND dream_id IN (SELECT dream_id FROM dream_voice_life WHERE scope = 'all')",
    ownerId,
    now,
  )
  await db.run(
    "UPDATE dream_voice_life SET expired = 1 WHERE owner_id = ? AND scope = 'cloud' AND expired = 0 AND dream_id IN (SELECT dream_id FROM dream_voice WHERE expires_at <= ?)",
    ownerId,
    now,
  )
}

/** The entry as stored, whether or not it currently belongs to the journal. */
export async function readStoredDream(db: Executor, ownerId: string, id: string): Promise<Dream | null> {
  const row: DreamRow | undefined = await db.get(`SELECT ${DREAM_COLUMNS} FROM dreams WHERE id = ?`, id)
  if (!row) return null
  if (row.owner_id !== ownerId) throw new JournalError("conflict")
  return toDream(row.id, await readFields(ownerId, "dreams", id, row), await readDreamVoice(db, ownerId, id, retentionNow()))
}

/** An entry of the journal. One in Recently Deleted, or deleted for good, counts as absent. */
export async function readDream(db: Executor, ownerId: string, id: string): Promise<Dream | null> {
  const dream = await readStoredDream(db, ownerId, id)
  if (!dream) return null
  return isSetAside(await lifecycleOf(db, ownerId, id)) ? null : dream
}

export async function readReceipt(db: Executor, ownerId: string, operationId: string): Promise<ReceiptRow | undefined> {
  const row: ReceiptRow | undefined = await db.get(`SELECT ${RECEIPT_COLUMNS} FROM operations WHERE owner_id = ? AND operation_id = ?`, ownerId, operationId)
  return row && readFields(ownerId, "operations", operationId, row)
}

export async function assertOwner(tx: Executor, epoch: number): Promise<void> {
  const row: { value: string } | undefined = await tx.get("SELECT value FROM meta WHERE key = 'writer_epoch'")
  if (!row || row.value !== String(epoch)) throw new JournalError("unavailable")
}

/** Applies missing migrations in order; refuses a database written by a newer build. */
export async function migrate(db: Database): Promise<void> {
  await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)")
  const rows: Array<{ id: number }> = await db.all("SELECT id FROM schema_migrations")
  const applied = new Set(rows.map((row) => Number(row.id)))
  const newest = Math.max(0, ...applied)
  const known = Math.max(...MIGRATIONS.map((migration) => migration.id))
  if (newest > known) throw new JournalError("unavailable")
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue
    await db
      .transactionAsync(async (tx: Tx) => {
        await tx.exec(migration.sql)
        if (migration.after) await migration.after(tx)
        await tx.run("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)", migration.id, migration.name, Date.now())
      })
      .immediate()
  }
}

/** Advances the ownership generation; this connection is the writer until it closes. */
export async function claimWriter(db: Database): Promise<number> {
  return db
    .transactionAsync(async (tx: Tx) => {
      const row: { value: string } | undefined = await tx.get("SELECT value FROM meta WHERE key = 'writer_epoch'")
      await checkpoint(tx)
      const epoch = Number(row?.value ?? 0) + 1
      if (!Number.isSafeInteger(epoch) || epoch <= 0) throw new JournalError("storage")
      await tx.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('writer_epoch', ?)", String(epoch))
      return epoch
    })
    .immediate()
}

/** Reads which can perform maintenance must fence the write in the same transaction. */
export function guarded<A>(db: Database, epoch: number, work: (tx: Tx) => Promise<A>): Promise<A> {
  return db.transactionAsync(async (tx: Tx) => {
    await assertOwner(tx, epoch)
    return work(tx)
  }).immediate()
}

/** The writer closes this connection before verifying the committed marker. */
export async function writeProbe(db: Database, epoch: number): Promise<string> {
  const marker = crypto.randomUUID()
  await guarded(db, epoch, async tx => {
    await tx.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('readiness_probe', ?)", marker)
  })
  return marker
}

export async function verifyProbe(db: Executor, epoch: number, marker: string): Promise<void> {
  await assertOwner(db, epoch)
  const row: { value: string } | undefined = await db.get("SELECT value FROM meta WHERE key = 'readiness_probe'")
  if (row?.value !== marker) throw new JournalError("storage")
}

const activeDream = `d.owner_id = ? AND NOT EXISTS (
  SELECT 1 FROM lifecycle l WHERE l.owner_id = d.owner_id AND l.id = d.id AND (l.trash IS NOT NULL OR l.purged = 1)
)`

/** Chronology for paging, local dates and sleep sessions. Never reads journal content. */
export async function times(db: Tx, ownerId: string, page?: number): Promise<Chronology> {
  const sql = `SELECT d.id, d.created_at AS createdAt FROM dreams d WHERE ${activeDream} ORDER BY d.created_at DESC, d.id`
  if (page === undefined) {
    const rows = await db.all(sql, ownerId)
    return { rows, total: rows.length }
  }
  const { total } = await db.get(`SELECT count(*) AS total FROM dreams d WHERE ${activeDream}`, ownerId)
  const last = Math.max(0, Math.ceil(total / DREAM_PAGE_SIZE) - 1)
  const offset = Math.min(page, last) * DREAM_PAGE_SIZE
  const rows = await db.all(`${sql} LIMIT ? OFFSET ?`, ownerId, DREAM_PAGE_SIZE, offset)
  return { rows, total }
}

/** An explicit selection limits both reads before any protected fields are opened. */
export async function list(db: Tx, ownerId: string, ids?: readonly string[]): Promise<Dream[]> {
  if (ids?.length === 0) return []
  const now = retentionNow()
  await expireDreamVoice(db, ownerId, now)
  const slots = ids?.map(() => "?").join(", ")
  const rows: DreamRow[] = await db.all(
    `SELECT d.id, d.owner_id, d.text, d.tags, d.created_at, d.updated_at, d.revision FROM dreams d
     WHERE ${activeDream} ${slots ? `AND d.id IN (${slots})` : ""}
     ORDER BY d.created_at DESC, d.id`,
    ownerId, ...(ids ?? []),
  )
  if (!rows.length) return []
  const selected = ids && rows.map(row => row.id)
  const voice: Array<{ dream_id: string; transcript: string; tone: string; expires_at: number; approved_at: number | null; scope: string | null; expired: number }> =
    await db.all(
      `SELECT v.dream_id, v.transcript, v.tone, v.expires_at, l.approved_at, l.scope, l.expired
       FROM dream_voice v LEFT JOIN dream_voice_life l ON l.dream_id = v.dream_id
       WHERE v.owner_id = ? AND (v.expires_at > ? OR l.scope IS NULL OR l.scope = 'cloud')
       ${selected ? `AND v.dream_id IN (${selected.map(() => "?").join(", ")})` : ""}`,
      ownerId, now, ...(selected ?? []),
    )
  const approved = await Promise.all(voice.filter(row => !clockUncertain() || row.scope === "cloud").map(row => readFields(ownerId, "dream_voice", row.dream_id, row)))
  const byDream = new Map(
    approved.map((row) => [
      row.dream_id,
      {
        transcript: row.transcript,
        tone: row.tone,
        expiresAt: row.expires_at,
        ...(row.expired === 1 || clockUncertain() ? { localOnly: true } : {}),
        ...(row.approved_at === null ? {} : { approvedAt: row.approved_at }),
        ...(row.scope === null ? {} : { scope: row.scope === "all" ? ("all" as const) : ("cloud" as const) }),
      },
    ]),
  )
  return Promise.all(rows.map(async row => toDream(row.id, await readFields(ownerId, "dreams", row.id, row), byDream.get(row.id))))
}

/**
 * Entry, operation receipt and outbox row commit together or not at all.
 * A repeated operation id is answered from its receipt: with the same input it
 * returns that result, with a different input it is refused.
 */
export async function save(db: Database, epoch: number, ownerId: string, input: SaveInput): Promise<Dream> {
  return db.transactionAsync((tx: Tx) => applySave(tx, epoch, ownerId, input)).immediate()
}

/** The save itself, for callers that commit it inside their own transaction. */
export async function applySave(tx: Tx, epoch: number, ownerId: string, input: SaveInput): Promise<Dream> {
  const canonical = canonicalInput(input)
  await assertOwner(tx, epoch)

  const receipt = await readReceipt(tx, ownerId, input.operationId)
  if (receipt) {
    if (receipt.input !== canonical) throw new JournalError("operation_mismatch")
    return toReceipt(receipt)
  }

  // Nothing can be written to an entry in Recently Deleted, and a purged id never comes back.
  if (isSetAside(await lifecycleOf(tx, ownerId, input.id))) throw new JournalError("conflict")

  const current = await readStoredDream(tx, ownerId, input.id)
  // Recheck the approved field inside the revision-checked write. Expiry can
  // remove it without incrementing the revision of the person's own notes.
  const source = input.preserveApproval
  if (source) {
    const field = current?.voice
    const prefix = current?.text.trim() ? current.text.trim() + "\n\n" : ""
    const edit = input.text.slice(prefix.length).trim()
    if (!field || field.localOnly || !field.transcript.trim() || field.approvedAt !== source.approvedAt ||
        field.expiresAt !== source.expiresAt || clockUncertain() || retentionNow() >= field.expiresAt ||
        !input.text.startsWith(prefix) || !edit || edit === field.transcript.trim()) throw new JournalError("conflict")
  }
  const committedAt = Date.now()
  let dream: Dream
  let kind: "create" | "edit"

  if (input.baseRevision === 0) {
    if (current) throw new JournalError("conflict")
    dream = { id: input.id, text: input.text, tags: input.tags, createdAt: input.createdAt, updatedAt: committedAt, revision: 1 }
    kind = "create"
    await tx.run(
      "INSERT INTO dreams (id, owner_id, text, tags, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
      dream.id,
      ownerId,
      await seal(ownerId, "dreams", dream.id, "text", dream.text),
      await seal(ownerId, "dreams", dream.id, "tags", JSON.stringify(dream.tags)),
      dream.createdAt,
      committedAt,
      1,
    )
  } else {
    if (!current) throw new JournalError("conflict")
    const result = await tx.run(
      "UPDATE dreams SET text = ?, tags = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ? AND revision = ?",
      await seal(ownerId, "dreams", input.id, "text", input.text),
      await seal(ownerId, "dreams", input.id, "tags", JSON.stringify(input.tags)),
      committedAt,
      input.id,
      ownerId,
      input.baseRevision,
    )
    if (result.changes !== 1) throw new JournalError("conflict")
    dream = { ...current, text: input.text, tags: input.tags, updatedAt: committedAt, revision: input.baseRevision + 1 }
    kind = "edit"
  }

  const tagJson = JSON.stringify(dream.tags)
  await tx.run(
    `INSERT INTO operations (owner_id, operation_id, dream_id, kind, input, text, tags, created_at, updated_at, revision, committed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ownerId,
    input.operationId,
    dream.id,
    kind,
    await seal(ownerId, "operations", input.operationId, "input", canonical),
    await seal(ownerId, "operations", input.operationId, "text", dream.text),
    await seal(ownerId, "operations", input.operationId, "tags", tagJson),
    dream.createdAt,
    dream.updatedAt,
    dream.revision,
    committedAt,
  )
  await tx.run(
    "INSERT INTO outbox (owner_id, operation_id, dream_id, kind, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ownerId,
    input.operationId,
    dream.id,
    kind,
    dream.revision,
    committedAt,
    committedAt,
  )
  // Committed with the entry: this save is what the replica will publish.
  await replicaQueue.enqueue(tx, ownerId, dream.id, input.operationId)
  return dream
}

/**
 * An entry as the server has it. A local unsent edit is never passed here: callers keep it aside.
 * `keepVoice` is set when the server reports the approved fields as expired in the cloud alone:
 * the copy on this phone then stays, private to it, instead of being replaced.
 */
export async function applyRemoteDream(tx: Executor, ownerId: string, dream: RemoteDream, keepVoice = false): Promise<void> {
  const row = await readStoredDream(tx, ownerId, dream.id)
  const tags = JSON.stringify(dream.tags)
  // Echoes of our own operation and a second pull of the same version
  // must not invalidate an editor that already has the current content.
  if (row && row.text === dream.text && row.updatedAt === dream.updatedAt &&
    JSON.stringify(row.tags) === tags && JSON.stringify(row.voice) === JSON.stringify(dream.voice)) return
  if (row) {
    await tx.run(
      "UPDATE dreams SET text = ?, tags = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ?",
      await seal(ownerId, "dreams", dream.id, "text", dream.text),
      await seal(ownerId, "dreams", dream.id, "tags", tags),
      dream.updatedAt,
      dream.id,
      ownerId,
    )
  } else {
    await tx.run(
      "INSERT INTO dreams (id, owner_id, text, tags, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, 1)",
      dream.id,
      ownerId,
      await seal(ownerId, "dreams", dream.id, "text", dream.text),
      await seal(ownerId, "dreams", dream.id, "tags", tags),
      dream.createdAt,
      dream.updatedAt,
    )
  }
  // An offline approval may already have expired before its first upload.
  // The receiving server has never seen those fields and cannot echo them.
  if (keepVoice || (!dream.voice && row?.voice?.localOnly && row.voice.scope === "cloud")) return
  // An approved suggestion keeps the deadline and the scope it was approved with.
  await tx.run("DELETE FROM dream_voice WHERE dream_id = ?", dream.id)
  await tx.run("DELETE FROM dream_voice_life WHERE dream_id = ?", dream.id)
  const voice = dream.voice
  if (voice !== undefined && voice.expiresAt > retentionNow()) {
    await tx.run(
      "INSERT INTO dream_voice (dream_id, owner_id, transcript, tone, expires_at) VALUES (?, ?, ?, ?, ?)",
      dream.id,
      ownerId,
      await seal(ownerId, "dream_voice", dream.id, "transcript", voice.transcript),
      await seal(ownerId, "dream_voice", dream.id, "tone", voice.tone),
      voice.expiresAt,
    )
    await noteVoiceLife(tx, dream.id, ownerId, voice.approvedAt ?? voice.expiresAt - 30 * DAY_MS, voice.scope ?? "cloud")
  }
}

/** Resolves whether a save intent committed, for when its reply was lost. An entry outside the journal answers null. */
export async function lookup(db: Tx, ownerId: string, operationId: string): Promise<Dream | null> {
  const receipt = await readReceipt(db, ownerId, operationId)
  if (!receipt) return null
  const dream = toReceipt(receipt)
  if (isSetAside(await lifecycleOf(db, ownerId, dream.id))) return null
  const voice = await readDreamVoice(db, ownerId, dream.id, retentionNow())
  return voice === undefined ? dream : { ...dream, voice }
}

/** Collapses any storage failure to a code; the cause's text never leaves the worker. */
export function toJournalError(cause: unknown): JournalError {
  if (cause instanceof JournalError) return cause
  if (cause instanceof SqliteError) {
    const code = String(cause.code ?? "")
    if (code.includes("FULL")) return new JournalError("quota")
    if (code.includes("IOERR")) return new JournalError("unavailable")
  }
  if (cause instanceof DOMException && cause.name === "QuotaExceededError") return new JournalError("quota")
  return new JournalError("storage")
}

/** Every table that holds rows of one account. The shared tables never lose rows here. */
const OWNER_TABLES = [
  "journal_keys",
  "dreams",
  "operations",
  "outbox",
  "recordings",
  "voice_receipts",
  "dream_voice",
  "dream_voice_life",
  "replica_entities",
  "replica_outbox",
  "replica_media",
  "replica_conflicts",
  "replica_cursor",
  "lifecycle",
  "replica_actions",
  "replica_settings",
  "training_items",
  "training_meta",
  "note_drafts",
] as const

/** Bind confirmation to the encrypted field versions, original media,
 * queued work and the phone's note drafts. Only counts and a digest
 * leave the database worker. */
export async function clearPreview(db: Executor, ownerId: string) {
  const changes = await db.all(
    `SELECT q.id, q.operation_id, e.wipe_pending FROM replica_outbox q
     JOIN replica_entities e ON e.owner_id = q.owner_id AND e.id = q.id
     WHERE q.owner_id = ? ORDER BY q.id`, ownerId)
  const training = await db.all(
    "SELECT id, operation_id FROM training_meta WHERE owner_id = ? AND operation_id IS NOT NULL ORDER BY id", ownerId)
  const audio = await db.all(
    `SELECT r.id, r.state, r.revision, r.chunks, m.original, e.ready, l.audio_expired FROM recordings r
     LEFT JOIN replica_entities e ON e.owner_id = r.owner_id AND e.id = r.id
     LEFT JOIN replica_media m ON m.owner_id = r.owner_id AND m.id = r.id
     LEFT JOIN lifecycle l ON l.owner_id = r.owner_id AND l.id = r.id
     WHERE r.owner_id = ? AND (r.state = 'draft' OR (r.chunks > 0 AND
       (COALESCE(e.ready, 0) = 0 OR l.audio_expired = 1)))
     ORDER BY r.id`, ownerId)
  // Sealed as stored, so words changed since the preview break the token.
  const noteDrafts: Array<{ id: string; draft: string }> = await db.all(
    "SELECT id, draft FROM note_drafts WHERE owner_id = ? ORDER BY id", ownerId)
  // An unrelated outbox edit cannot replace an expired cloud copy.
  const localFields: Array<{ id: string; transcript: string; tone: string }> = await db.all(
    `SELECT l.dream_id AS id, v.expires_at, v.transcript, v.tone FROM dream_voice_life l
     JOIN dream_voice v ON v.owner_id = l.owner_id AND v.dream_id = l.dream_id
     WHERE l.owner_id = ? AND l.scope = 'cloud' AND (l.expired = 1 OR v.expires_at <= ? OR ? = 1)
     ORDER BY l.dream_id`, ownerId, retentionNow(), clockUncertain() ? 1 : 0)
  let fields = 0
  for (const row of localFields) {
    for (const column of ["transcript", "tone"] as const) {
      if (await unseal(ownerId, "dream_voice", row.id, column, row[column])) fields++
    }
  }
  const pending = new Set(changes.map(row => row.id))
  for (const row of audio) if (row.state === "kept" && row.audio_expired !== 1) pending.add(row.id)
  const bytes = new TextEncoder().encode(JSON.stringify([ownerId, changes, training, audio, localFields, noteDrafts]))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return {
    token: Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join(""),
    pending: pending.size + training.length,
    wipes: changes.filter(row => row.wipe_pending === 1).length,
    drafts: audio.filter(row => row.state === "draft").length + noteDrafts.length,
    originals: audio.filter(row => row.state === "kept" && row.original !== 0 && row.audio_expired !== 1).length,
    expiredOriginals: audio.filter(row => row.state === "kept" && row.original !== 0 && row.audio_expired === 1).length,
    downloads: audio.filter(row => row.state === "kept" && row.original === 0).length,
    localFields: fields,
  }
}

export type ClearPreview = Awaited<ReturnType<typeof clearPreview>>

/**
 * Removes everything of one account from this phone: entries, drafts,
 * recordings and their keys, receipts, queues, conflicts and policy. Other
 * accounts and the shared tables stay. A key that outlives its rows fails
 * with `cleanup_pending`, so the caller tries again; the rows are gone by then.
 */
export async function clearOwner(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, token?: string): Promise<void> {
  const prefix = "[" + JSON.stringify(ownerId) + ","
  const names = (await keys.names()).filter((name) => name.startsWith(prefix))
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      if (token !== undefined) {
        const state = await clearPreview(tx, ownerId)
        // A retry after row deletion may still need to finish key cleanup.
        // Anything that exists nowhere else refuses a stale token too.
        if (state.token !== token &&
          (state.pending || state.drafts || state.localFields || state.originals || state.expiredOriginals || state.downloads)) {
          throw new JournalError("conflict")
        }
      }
      await tx.run("DELETE FROM voice_chunks WHERE recording_id IN (SELECT id FROM recordings WHERE owner_id = ?)", ownerId)
      for (const table of OWNER_TABLES) await tx.run(`DELETE FROM ${table} WHERE owner_id = ?`, ownerId)
    })
    .immediate()
  for (const name of names) {
    await keys.remove(name)
  }
  await forgetContent(ownerId)
  // An unreadable key store cannot establish successful erasure.
  if ((await keys.names()).some(name => name.startsWith(prefix))) throw new JournalError("cleanup_pending")
}
