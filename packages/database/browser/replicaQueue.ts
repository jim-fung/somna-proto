/**
 * The local outbox of the replica: one durable intent per entry or recording,
 * written in the same transaction as the local change that publishes it.
 *
 * An intent holds no content. The words, tags and recording details are read
 * from the local rows when the page asks what to send, so nothing is copied.
 */
import type { TrashAction } from "../../domain/src/retention.ts"

interface Executor {
  get(sql: string, ...args: unknown[]): Promise<any>
  all(sql: string, ...args: unknown[]): Promise<any[]>
  run(sql: string, ...args: unknown[]): Promise<{ changes: number }>
}

interface EntityPatch {
  readonly version?: number
  readonly wiped?: boolean
  readonly ready?: boolean
}

/** What the server last said about `id`, created on first mention. Fields left out keep their value. */
export async function setEntity(tx: Executor, ownerId: string, id: string, patch: EntityPatch = {}): Promise<void> {
  const sets: Array<string> = []
  const values: Array<unknown> = []
  if (patch.version !== undefined) {
    sets.push("version = ?")
    values.push(patch.version)
  }
  if (patch.wiped !== undefined) {
    sets.push("wiped = ?")
    values.push(patch.wiped ? 1 : 0)
  }
  if (patch.ready !== undefined) {
    sets.push("ready = ?")
    values.push(patch.ready ? 1 : 0)
  }
  // enqueue() is also used for an existing row (migration, edit or wipe).
  // An empty patch must leave its version and terminal fence intact.
  if (!sets.length && await tx.get("SELECT 1 FROM replica_entities WHERE owner_id = ? AND id = ?", ownerId, id)) return
  let changed = 0
  if (sets.length > 0) {
    changed = (await tx.run(`UPDATE replica_entities SET ${sets.join(", ")} WHERE owner_id = ? AND id = ?`, ...values, ownerId, id)).changes
  }
  if (changed === 0) {
    await tx.run(
      "INSERT INTO replica_entities (owner_id, id, version, wiped, ready) VALUES (?, ?, ?, ?, ?)",
      ownerId,
      id,
      patch.version ?? 0,
      patch.wiped === true ? 1 : 0,
      patch.ready === true ? 1 : 0,
    )
  }
}

/**
 * Queues `id` for upload, replacing any earlier unsent intent for it. The
 * operation id stays the same across retries until the local content changes.
 * `base` is the server version the intent is built on; without it the version
 * last heard from the server, which is zero for something it has never seen.
 */
export async function enqueue(
  tx: Executor,
  ownerId: string,
  id: string,
  operationId: string,
  base?: number,
  resolve = false,
  action?: TrashAction,
): Promise<void> {
  await setEntity(tx, ownerId, id)
  // A pull can advance the observed version while edits are still local. A
  // second edit to that same draft did not start from the newly received head.
  const row: { version: number } = await tx.get(
    `SELECT COALESCE(q.base, e.version) AS version FROM replica_entities e
     LEFT JOIN replica_outbox q ON q.owner_id = e.owner_id AND q.id = e.id
     WHERE e.owner_id = ? AND e.id = ?`, ownerId, id,
  )
  const now = Date.now()
  const prior = await tx.get("SELECT kind, event_id, at FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, id)
  // An ordinary edit made after an offline restore must still restore that event.
  if (!action && prior && (prior.kind === "restore" || prior.kind === "local-restore")) {
    action = { kind: "restore", eventId: prior.event_id, at: prior.at, unpublished: prior.kind === "local-restore" }
  }
  await tx.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, id)
  await tx.run(
    "INSERT INTO replica_outbox (owner_id, id, operation_id, base, resolve, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ownerId,
    id,
    operationId,
    base ?? row.version,
    resolve ? 1 : 0,
    now,
    now,
  )
  // A trash, restore or purge travels with its intent and cites its exact event.
  if (action !== undefined) {
    await tx.run("DELETE FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, id)
    const kind = action.kind === "purge" ? "confirmed-purge" : action.kind
    await tx.run(
      "INSERT INTO replica_actions (owner_id, id, operation_id, kind, event_id, at) VALUES (?, ?, ?, ?, ?, ?)",
      ownerId,
      id,
      operationId,
      (action.unpublished || (prior?.kind === "trash" && prior.event_id === action.eventId && action.kind !== "trash"))
        ? "local-" + kind : kind,
      action.eventId,
      action.at,
    )
  }
}

/** The permanent fence outlives the need to deliver this particular removal. */
export async function queueWipe(tx: Executor, ownerId: string, id: string, recordedAt: number): Promise<void> {
  await markWiped(tx, ownerId, id)
  await tx.run("UPDATE replica_entities SET wipe_pending = 1, removed_recording_at = ? WHERE owner_id = ? AND id = ?", recordedAt, ownerId, id)
}

/** The audio of `id` is gone for good. Later edits of its entry keep this flag. */
export async function markWiped(tx: Executor, ownerId: string, id: string): Promise<void> {
  await setEntity(tx, ownerId, id, { wiped: true, ready: false })
}

/** Where a kept recording's audio came from: captured here, or fetched from another device. */
export async function noteMedia(tx: Executor, ownerId: string, id: string, original: boolean): Promise<void> {
  const row: { original: number } | undefined = await tx.get("SELECT original FROM replica_media WHERE owner_id = ? AND id = ?", ownerId, id)
  // A row that exists already says where the audio really came from.
  if (row === undefined) {
    await tx.run("INSERT INTO replica_media (owner_id, id, original, excluded) VALUES (?, ?, ?, 0)", ownerId, id, original ? 1 : 0)
  }
}

export async function dropMedia(tx: Executor, ownerId: string, id: string): Promise<void> {
  await tx.run("DELETE FROM replica_media WHERE owner_id = ? AND id = ?", ownerId, id)
}

/**
 * Run once, when the replica tables are created. Nothing saved before could
 * reach a server, so every entry and kept recording already here is unsent.
 */
export async function backfill(tx: Executor): Promise<void> {
  // The tables were made in this same transaction, so nothing is there yet.
  await tx.run("INSERT INTO replica_entities (owner_id, id, version, wiped, ready) SELECT owner_id, id, 0, 0, 0 FROM dreams")
  await tx.run(
    "UPDATE replica_entities SET wiped = 1 WHERE EXISTS (SELECT 1 FROM voice_receipts r WHERE r.owner_id = replica_entities.owner_id AND r.dream_id = replica_entities.id)",
  )
  // The latest pending journal operation of each entry already names its intent.
  const latest: Array<{ owner_id: string; id: string; operation_id: string }> = await tx.all(
    `SELECT o.owner_id, o.dream_id AS id, o.operation_id FROM outbox o
     WHERE o.state = 'pending' AND o.seq = (SELECT MAX(x.seq) FROM outbox x WHERE x.owner_id = o.owner_id AND x.dream_id = o.dream_id)`,
  )
  for (const row of latest) {
    await enqueue(tx, row.owner_id, row.id, row.operation_id, 0)
  }
  const unsent: Array<{ owner_id: string; id: string }> = await tx.all(
    "SELECT d.owner_id, d.id FROM dreams d WHERE NOT EXISTS (SELECT 1 FROM replica_outbox q WHERE q.owner_id = d.owner_id AND q.id = d.id)",
  )
  for (const row of unsent) await enqueue(tx, row.owner_id, row.id, crypto.randomUUID(), 0)
  const kept: Array<{ owner_id: string; id: string }> = await tx.all("SELECT owner_id, id FROM recordings WHERE state = 'kept'")
  for (const row of kept) {
    await enqueue(tx, row.owner_id, row.id, crypto.randomUUID(), 0)
    await noteMedia(tx, row.owner_id, row.id, true)
  }
}
