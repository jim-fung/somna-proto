import { SqliteError, type Database } from "@tursodatabase/database-wasm"
import type { Dream, SaveInput } from "../../domain/src/dream.ts"
import { JournalError } from "./errors.ts"
import * as replicaQueue from "./replicaQueue.ts"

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
const VOICE_COLUMNS = "transcript, tone, expires_at"

/** The normalized save intent a receipt answers, in one fixed shape. */
export const canonicalInput = (input: SaveInput): string =>
  JSON.stringify([input.id, input.text, input.tags, input.createdAt, input.baseRevision])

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
  readonly voice?: { readonly transcript: string; readonly tone: string; readonly expiresAt: number }
}

/** The entry exactly as this operation committed it, whatever was edited since. */
export function toReceipt(row: ReceiptRow): Dream {
  const input: unknown = JSON.parse(row.input)
  if (!Array.isArray(input) || typeof input[0] !== "string") throw new JournalError("storage")
  return toDream(input[0], row)
}

/**
 * The approved machine-derived fields of one entry while they last. An expired
 * row is removed as soon as it is read; the personal text and tags are untouched.
 */
export async function readDreamVoice(db: Executor, dreamId: string, now: number): Promise<Dream["voice"] | undefined> {
  const row: { transcript: string; tone: string; expires_at: number } | undefined = await db.get(
    `SELECT ${VOICE_COLUMNS} FROM dream_voice WHERE dream_id = ?`,
    dreamId,
  )
  if (row === undefined) return undefined
  if (row.expires_at <= now) {
    await db.run("DELETE FROM dream_voice WHERE dream_id = ?", dreamId)
    return undefined
  }
  return { transcript: row.transcript, tone: row.tone, expiresAt: row.expires_at }
}

/** Removes every approved field of this account whose time is up, before a list reads them. */
async function expireDreamVoice(db: Executor, ownerId: string, now: number): Promise<void> {
  await db.run("DELETE FROM dream_voice WHERE owner_id = ? AND expires_at <= ?", ownerId, now)
}

export async function readDream(db: Executor, ownerId: string, id: string): Promise<Dream | null> {
  const row: DreamRow | undefined = await db.get(`SELECT ${DREAM_COLUMNS} FROM dreams WHERE id = ?`, id)
  if (!row) return null
  if (row.owner_id !== ownerId) throw new JournalError("conflict")
  return toDream(row.id, row, await readDreamVoice(db, id, Date.now()))
}

export async function readReceipt(db: Executor, ownerId: string, operationId: string): Promise<ReceiptRow | undefined> {
  return db.get(`SELECT ${RECEIPT_COLUMNS} FROM operations WHERE owner_id = ? AND operation_id = ?`, ownerId, operationId)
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
      const epoch = Number(row?.value ?? 0) + 1
      await tx.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('writer_epoch', ?)", String(epoch))
      return epoch
    })
    .immediate()
}

/** Commits one small write and reads it back, proving this build can persist here. */
export async function probe(db: Database, epoch: number): Promise<void> {
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      await tx.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_probe_at', ?)", String(Date.now()))
      const row: { value: string } | undefined = await tx.get("SELECT value FROM meta WHERE key = 'last_probe_at'")
      if (!row) throw new JournalError("storage")
    })
    .immediate()
}

export async function list(db: Database, ownerId: string): Promise<Dream[]> {
  const now = Date.now()
  await expireDreamVoice(db, ownerId, now)
  const rows: DreamRow[] = await db.all(`SELECT ${DREAM_COLUMNS} FROM dreams WHERE owner_id = ? ORDER BY created_at DESC, id`, ownerId)
  const voice: Array<{ dream_id: string; transcript: string; tone: string; expires_at: number }> = await db.all(
    `SELECT dream_id, ${VOICE_COLUMNS} FROM dream_voice WHERE owner_id = ? AND expires_at > ?`,
    ownerId,
    now,
  )
  const byDream = new Map(voice.map((row) => [row.dream_id, { transcript: row.transcript, tone: row.tone, expiresAt: row.expires_at }]))
  return rows.map((row) => toDream(row.id, row, byDream.get(row.id)))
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

  const current = await readDream(tx, ownerId, input.id)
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
      dream.text,
      JSON.stringify(dream.tags),
      dream.createdAt,
      committedAt,
      1,
    )
  } else {
    if (!current) throw new JournalError("conflict")
    const result = await tx.run(
      "UPDATE dreams SET text = ?, tags = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ? AND revision = ?",
      input.text,
      JSON.stringify(input.tags),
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
    canonical,
    dream.text,
    tagJson,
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

/** An entry as the server has it. A local unsent edit is never passed here: callers keep it aside. */
export async function applyRemoteDream(tx: Executor, ownerId: string, dream: RemoteDream): Promise<void> {
  const row = await readDream(tx, ownerId, dream.id)
  const tags = JSON.stringify(dream.tags)
  // Echoes of our own operation and a second pull of the same version
  // must not invalidate an editor that already has the current content.
  if (row && row.text === dream.text && row.updatedAt === dream.updatedAt &&
    JSON.stringify(row.tags) === tags && JSON.stringify(row.voice) === JSON.stringify(dream.voice)) return
  if (row) {
    await tx.run(
      "UPDATE dreams SET text = ?, tags = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND owner_id = ?",
      dream.text,
      tags,
      dream.updatedAt,
      dream.id,
      ownerId,
    )
  } else {
    await tx.run(
      "INSERT INTO dreams (id, owner_id, text, tags, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, 1)",
      dream.id,
      ownerId,
      dream.text,
      tags,
      dream.createdAt,
      dream.updatedAt,
    )
  }
  // An approved suggestion keeps the deadline it was approved with.
  await tx.run("DELETE FROM dream_voice WHERE dream_id = ?", dream.id)
  const voice = dream.voice
  if (voice !== undefined && voice.expiresAt > Date.now()) {
    await tx.run(
      "INSERT INTO dream_voice (dream_id, owner_id, transcript, tone, expires_at) VALUES (?, ?, ?, ?, ?)",
      dream.id,
      ownerId,
      voice.transcript,
      voice.tone,
      voice.expiresAt,
    )
  }
}

/** Resolves whether a save intent committed, for when its reply was lost. */
export async function lookup(db: Database, ownerId: string, operationId: string): Promise<Dream | null> {
  const receipt = await readReceipt(db, ownerId, operationId)
  if (!receipt) return null
  const dream = toReceipt(receipt)
  const voice = await readDreamVoice(db, dream.id, Date.now())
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
