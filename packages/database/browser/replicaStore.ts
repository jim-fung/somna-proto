/**
 * The local half of synchronization: what this phone still has to send, what
 * the server has answered, and which audio is here. All of it lives in the
 * journal database and changes in the same transactions as the journal itself.
 *
 * The page's coordinator does the talking: it reads `state`, uploads, and
 * feeds back pages and acknowledgements. Nothing here opens a connection.
 */
import type { Database } from "@tursodatabase/database-wasm"
import type { ChangePage, MediaState, ReplicaState, SyncOperation, SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import { JournalError } from "./errors.ts"
import * as replicaQueue from "./replicaQueue.ts"
import { applyRemoteDream, assertOwner, readDream, type Executor, type Tx } from "./store.ts"
import { finishRemoval, current, installRemote } from "./voiceStore.ts"
import { generateVoiceKey, sealChunk, toBytes, voiceKeyName, type VoiceKeys } from "./voiceKeys.ts"

/** Downloaded audio is sealed in pieces of this size, like a recording's checkpoints. */
const DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024

interface EntityRow {
  version: number
  wiped: number
  ready: number
}

interface IntentRow {
  id: string
  operation_id: string
  base: number
  resolve: number
}

const entityOf = (db: Executor, ownerId: string, id: string): Promise<EntityRow | undefined> =>
  db.get("SELECT version, wiped, ready FROM replica_entities WHERE owner_id = ? AND id = ?", ownerId, id)

async function removeKept(tx: Tx, ownerId: string, id: string, wiped: string[]) {
  const row = await tx.get("SELECT 1 FROM recordings WHERE owner_id = ? AND id = ? AND state = 'kept'", ownerId, id)
  if (row) {
    await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", id)
    await tx.run("DELETE FROM recordings WHERE id = ? AND owner_id = ?", id, ownerId)
    wiped.push(id)
  }
  await replicaQueue.dropMedia(tx, ownerId, id)
}

/** What `id` is to the server right now, read from the local rows. Null when there is nothing to send. */
async function valueOf(db: Executor, ownerId: string, id: string): Promise<SyncValue | null> {
  const entity = await entityOf(db, ownerId, id)
  const wiped = entity !== undefined && entity.wiped === 1
  const dream = await readDream(db, ownerId, id)
  if (dream) return { dream, recording: null, wiped }
  const recording = await current(db, ownerId, id)
  // A draft never leaves this phone, so it is never something to send.
  if (recording && recording.state === "kept") {
    // Neither the number of local encrypted pieces nor the worker revision
    // belongs to the synchronized review. They vary with download preferences.
    return { dream: null, recording: { ...recording, chunks: 0, revision: 1 }, wiped }
  }
  return wiped ? { dream: null, recording: null, wiped: true } : null
}

/** The cursor, every unsent intent with its current value, the kept audio and the open conflicts. */
export async function state(db: Database, ownerId: string): Promise<ReplicaState> {
  const cursor: { cursor: number } | undefined = await db.get("SELECT cursor FROM replica_cursor WHERE owner_id = ?", ownerId)
  const queued: IntentRow[] = await db.all(
    "SELECT id, operation_id, base, resolve FROM replica_outbox WHERE owner_id = ? ORDER BY created_at, id",
    ownerId,
  )
  const pending: Array<SyncOperation> = []
  for (const row of queued) {
    const value = await valueOf(db, ownerId, row.id)
    if (value === null) {
      // Nothing is left to send for this id, for example a recording still a draft.
      await db.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, row.id)
      continue
    }
    pending.push({ id: row.id, operationId: row.operation_id, base: row.base, resolve: row.resolve === 1, value })
  }
  const rows: Array<{
    id: string
    created_at: number
    bytes: number
    chunks: number
    original: number | null
    excluded: number | null
    ready: number | null
    wiped: number | null
  }> = await db.all(
    `SELECT r.id, r.created_at, r.bytes, r.chunks, m.original, m.excluded, e.ready, e.wiped
     FROM recordings r
     LEFT JOIN replica_media m ON m.owner_id = r.owner_id AND m.id = r.id
     LEFT JOIN replica_entities e ON e.owner_id = r.owner_id AND e.id = r.id
     WHERE r.owner_id = ? AND r.state = 'kept'
     ORDER BY r.created_at DESC, r.id`,
    ownerId,
  )
  const media: Array<MediaState> = rows.map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    bytes: row.bytes,
    local: row.chunks > 0,
    original: row.original === null || row.original === 1,
    ready: row.ready === 1 && row.wiped !== 1,
    excluded: row.excluded === 1,
  }))
  const open: Array<{ record: string }> = await db.all("SELECT record FROM replica_conflicts WHERE owner_id = ? ORDER BY id", ownerId)
  return {
    cursor: cursor === undefined ? 0 : cursor.cursor,
    pending,
    media,
    conflicts: open.map((row) => JSON.parse(row.record) as SyncRecord),
  }
}

/**
 * One record as the server has it. Without an unsent local change the rows
 * follow the server. With one they stay as they are, and its intent keeps the
 * base it was built on, so the server can judge the two versions.
 * `wiped` collects the recordings whose key must go once this commits.
 */
async function applyRecord(tx: Tx, ownerId: string, record: SyncRecord, wiped: Array<string>): Promise<void> {
  const entity = await entityOf(tx, ownerId, record.id)
  if (entity && record.version < entity.version) return
  let isWiped = entity !== undefined && entity.wiped === 1
  let queued: { operation_id: string } | undefined = await tx.get(
    "SELECT operation_id FROM replica_outbox WHERE owner_id = ? AND id = ?",
    ownerId,
    record.id,
  )

  if (record.wiped) {
    isWiped = true
    // A removal heard from the server is final. The audio, its key and a
    // queued upload go, whatever was edited here.
    await removeKept(tx, ownerId, record.id, wiped)
    // An intent that also carries an entry keeps it: only its audio part is stale.
    const dream = await tx.get("SELECT owner_id FROM dreams WHERE owner_id = ? AND id = ?", ownerId, record.id)
    if (!dream) {
      await tx.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, record.id)
      queued = undefined
    }
  }

  await replicaQueue.setEntity(tx, ownerId, record.id, { version: record.version, wiped: isWiped, ready: record.ready })
  await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, record.id)
  if (record.conflicts.length > 0) {
    // The server keeps both versions under one record; the page shows them until the person chooses.
    await tx.run(
      "INSERT INTO replica_conflicts (owner_id, id, version, record) VALUES (?, ?, ?, ?)",
      ownerId,
      record.id,
      record.version,
      JSON.stringify(record),
    )
  }

  if (queued === undefined) {
    if (record.dream !== null) await applyRemoteDream(tx, ownerId, record.dream)
    // A removed recording is never brought back, whatever arrives for it later.
    if (record.recording !== null && !isWiped) await installRemote(tx, ownerId, record.recording)
  }
}

/** Applies a page of changes and the cursor that follows it in one commit. */
export async function receive(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, page: ChangePage): Promise<void> {
  const wiped: Array<string> = []
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      // A later record in the page supersedes an earlier one for the same id.
      const latest = new Map<string, SyncRecord>()
      for (const record of page.records) latest.set(record.id, record)
      for (const record of latest.values()) await applyRecord(tx, ownerId, record, wiped)
      // The cursor only moves with the page it belongs to.
      await tx.run("DELETE FROM replica_cursor WHERE owner_id = ?", ownerId)
      await tx.run("INSERT INTO replica_cursor (owner_id, cursor) VALUES (?, ?)", ownerId, page.cursor)
    })
    .immediate()
  for (const id of wiped) await finishRemoval(keys, ownerId, id)
}

/**
 * The server's answer to one sent operation. The intent it answers is consumed
 * and the result applied. A newer edit of the same id made while it was in
 * flight stays queued, on the version the server has just committed.
 */
export async function ack(
  db: Database,
  epoch: number,
  keys: VoiceKeys,
  ownerId: string,
  operationId: string,
  record: SyncRecord,
): Promise<void> {
  const wiped: Array<string> = []
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const queued: IntentRow | undefined = await tx.get(
        "SELECT id, operation_id, base, resolve FROM replica_outbox WHERE owner_id = ? AND operation_id = ?",
        ownerId,
        operationId,
      )
      const answered = queued !== undefined && queued.id === record.id
      if (answered) {
        await tx.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, record.id)
        await tx.run("UPDATE outbox SET state = 'done', updated_at = ? WHERE owner_id = ? AND dream_id = ? AND state = 'pending'", Date.now(), ownerId, record.id)
      }
      await applyRecord(tx, ownerId, record, wiped)
      if (!answered) await tx.run("UPDATE replica_outbox SET base = ? WHERE owner_id = ? AND id = ?", record.version, ownerId, record.id)
    })
    .immediate()
  for (const id of wiped) await finishRemoval(keys, ownerId, id)
}

/** The person's own choice among conflicting versions, sent against the server's current version. */
export async function resolve(
  db: Database,
  epoch: number,
  keys: VoiceKeys,
  ownerId: string,
  id: string,
  version: number,
  value: SyncValue,
): Promise<void> {
  const wiped: Array<string> = []
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const entity = await entityOf(tx, ownerId, id)
      if (!entity || entity.version !== version) throw new JournalError("conflict")
      const recording = value.recording
      // Removed audio stays removed, and something must be chosen.
      if ((entity !== undefined && entity.wiped === 1 && recording !== null) || (!value.wiped && value.dream === null && recording === null)) {
        throw new JournalError("invalid")
      }
      if (value.wiped) {
        await removeKept(tx, ownerId, id, wiped)
        await replicaQueue.markWiped(tx, ownerId, id)
      }
      if (value.dream !== null) await applyRemoteDream(tx, ownerId, value.dream)
      if (recording !== null) await installRemote(tx, ownerId, recording)
      await replicaQueue.setEntity(tx, ownerId, id, { version })
      await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID(), version, true)
      await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, id)
    })
    .immediate()
  for (const id of wiped) await finishRemoval(keys, ownerId, id)
}

/** Audio fetched from the server, sealed here under a fresh key. Only a still kept recording takes it. */
export async function download(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, id: string, data: Uint8Array): Promise<void> {
  const row = await current(db, ownerId, id)
  if (!row || row.state !== "kept") throw new JournalError("conflict")
  // Never replace an existing key. This also protects an original if two
  // windows request the same clip while a download is still in flight.
  if (row.chunks > 0) return
  const entity = await entityOf(db, ownerId, id)
  if (entity !== undefined && entity.wiped === 1) throw new JournalError("conflict")
  // Already here: the copy in place stays, and its key with it.
  if (row.chunks > 0) return
  const bytes = toBytes(data)
  if (!entity?.ready || bytes.byteLength === 0 || bytes.byteLength !== row.bytes) throw new JournalError("invalid")
  const key = await generateVoiceKey()
  const parts: Array<Uint8Array<ArrayBuffer>> = []
  for (let offset = 0; offset < bytes.byteLength; offset += DOWNLOAD_CHUNK_BYTES) {
    const sequence = parts.length
    parts.push(await sealChunk(key, ownerId, id, sequence, bytes.subarray(offset, offset + DOWNLOAD_CHUNK_BYTES)))
  }
  // The key goes first: without it the rows about to be written could never be read.
  const name = voiceKeyName(ownerId, id)
  await keys.put(name, key)
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const now = await current(tx, ownerId, id)
      if (!now || now.state !== "kept") throw new JournalError("conflict")
      const committedAt = Date.now()
      await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", id)
      for (const [sequence, sealed] of parts.entries()) {
        await tx.run("INSERT INTO voice_chunks (recording_id, sequence, data, bytes, created_at) VALUES (?, ?, ?, ?, ?)", id, sequence, sealed, sealed.length, committedAt)
      }
      await tx.run(
        "UPDATE recordings SET chunks = ?, bytes = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
        parts.length,
        bytes.byteLength,
        committedAt,
        id,
        ownerId,
      )
      // A manual download ends an earlier removal from this phone.
      await tx.run("UPDATE replica_media SET excluded = 0 WHERE owner_id = ? AND id = ?", ownerId, id)
    })
    .immediate()
    .catch(async (error: unknown) => {
      await keys.remove(name).catch(() => undefined)
      throw error
    })
}

/** Drops this phone's cached copy of a recording made elsewhere. The original made here is never dropped. */
export async function evict(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, id: string): Promise<void> {
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const row = await current(tx, ownerId, id)
      if (!row || row.state !== "kept") throw new JournalError("conflict")
      const media: { original: number } | undefined = await tx.get(
        "SELECT original FROM replica_media WHERE owner_id = ? AND id = ?",
        ownerId,
        id,
      )
      if (media === undefined || media.original === 1) throw new JournalError("conflict")
      await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", id)
      await tx.run(
        "UPDATE recordings SET chunks = 0, updated_at = ? WHERE id = ? AND owner_id = ?",
        Date.now(),
        id,
        ownerId,
      )
      await tx.run("UPDATE replica_media SET excluded = 1 WHERE owner_id = ? AND id = ?", ownerId, id)
    })
    .immediate()
  await finishRemoval(keys, ownerId, id)
}
