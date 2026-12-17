/**
 * Retention on this phone: Recently Deleted, the terminal fence of a permanent
 * deletion, expiry of approved machine-derived fields and of cloud audio, and
 * the account's policy as last heard from the server.
 *
 * A trashed entry keeps its rows so an exact restore can bring it back. A
 * purged one loses every row that holds content and keeps only a tombstone
 * that says the id may never come back.
 */
import { DAY_MS, defaultSettings, type PolicyState, type TrashAction, type TrashEvent } from "../../domain/src/retention.ts"
import { JournalError } from "./errors.ts"
import * as replicaQueue from "./replicaQueue.ts"

export interface Executor {
  get(sql: string, ...args: unknown[]): Promise<any>
  all(sql: string, ...args: unknown[]): Promise<any[]>
  run(sql: string, ...args: unknown[]): Promise<{ changes: number }>
}

export interface LifeRow {
  purged: number
  trash: string | null
  audio_expired: number
  audio_expires_at: number | null
  ai_expired: number
  ai_scope: string | null
}

interface LifePatch {
  readonly purged?: boolean
  readonly trash?: TrashEvent | null
  readonly audioExpired?: boolean
  readonly audioExpiresAt?: number | null
  readonly aiExpired?: boolean
  readonly aiScope?: "cloud" | "all"
}

export const lifecycleOf = (db: Executor, ownerId: string, id: string): Promise<LifeRow | undefined> =>
  db.get("SELECT purged, trash, audio_expired, audio_expires_at, ai_expired, ai_scope FROM lifecycle WHERE owner_id = ? AND id = ?", ownerId, id)

/** True while the entry sits in Recently Deleted or is deleted for good, so it is not part of the journal. */
export const isSetAside = (row: LifeRow | undefined): boolean => row !== undefined && (row.trash !== null || row.purged === 1)

/** What this phone knows about the lifetime of `id`, created on first mention. Fields left out keep their value. */
export async function setLifecycle(tx: Executor, ownerId: string, id: string, patch: LifePatch): Promise<void> {
  const sets: Array<string> = []
  const values: Array<unknown> = []
  if (patch.purged !== undefined) {
    sets.push("purged = ?")
    values.push(patch.purged ? 1 : 0)
  }
  if (patch.trash !== undefined) {
    sets.push("trash = ?")
    values.push(patch.trash === null ? null : JSON.stringify(patch.trash))
  }
  if (patch.audioExpired !== undefined) {
    sets.push("audio_expired = ?")
    values.push(patch.audioExpired ? 1 : 0)
  }
  if (patch.audioExpiresAt !== undefined) {
    sets.push("audio_expires_at = ?")
    values.push(patch.audioExpiresAt)
  }
  if (patch.aiExpired !== undefined) {
    sets.push("ai_expired = ?")
    values.push(patch.aiExpired ? 1 : 0)
  }
  if (patch.aiScope !== undefined) {
    sets.push("ai_scope = ?")
    values.push(patch.aiScope)
  }
  let changed = 0
  if (sets.length > 0) {
    changed = (await tx.run(`UPDATE lifecycle SET ${sets.join(", ")} WHERE owner_id = ? AND id = ?`, ...values, ownerId, id)).changes
  }
  if (changed === 0) {
    await tx.run(
      "INSERT INTO lifecycle (owner_id, id, purged, trash, audio_expired, audio_expires_at, ai_expired, ai_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ownerId,
      id,
      patch.purged === true ? 1 : 0,
      patch.trash === undefined || patch.trash === null ? null : JSON.stringify(patch.trash),
      patch.audioExpired === true ? 1 : 0,
      patch.audioExpiresAt ?? null,
      patch.aiExpired === true ? 1 : 0,
      patch.aiScope ?? null,
    )
  }
}

type PurgeHook = (tx: Executor, ownerId: string, dreamId: string) => Promise<void>
const purgeHooks: Array<PurgeHook> = []

/** Lets another collection react to an entry deleted for good, inside the same transaction. */
export const onDreamPurged = (hook: PurgeHook): void => {
  purgeHooks.push(hook)
}

/** Removes every row of an entry that holds content. Only the lifecycle tombstone stays. */
export async function purgeDream(tx: Executor, ownerId: string, id: string): Promise<void> {
  await tx.run("DELETE FROM dreams WHERE id = ? AND owner_id = ?", id, ownerId)
  await tx.run("DELETE FROM dream_voice WHERE dream_id = ? AND owner_id = ?", id, ownerId)
  await tx.run("DELETE FROM dream_voice_life WHERE dream_id = ? AND owner_id = ?", id, ownerId)
  // Receipts and history carry the words and tags too.
  await tx.run("DELETE FROM operations WHERE dream_id = ? AND owner_id = ?", id, ownerId)
  await tx.run("DELETE FROM outbox WHERE dream_id = ? AND owner_id = ?", id, ownerId)
  await tx.run("DELETE FROM voice_receipts WHERE dream_id = ? AND owner_id = ?", id, ownerId)
  await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, id)
  for (const hook of purgeHooks) await hook(tx, ownerId, id)
}

/** Cites the current trash event for good and queues the deletion for the server. */
export async function purgeTrashed(tx: Executor, ownerId: string, id: string, event: TrashEvent, at: number): Promise<void> {
  await purgeDream(tx, ownerId, id)
  await setLifecycle(tx, ownerId, id, { purged: true, trash: null })
  await replicaQueue.markWiped(tx, ownerId, id)
  const action: TrashAction = { kind: "purge", eventId: event.eventId, at }
  await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID(), undefined, false, action)
}

/** Recently Deleted lasts thirty days. Due entries are deleted here, each citing its own event. */
export async function sweepTrash(tx: Executor, ownerId: string, now: number) {
  const expiredIds: string[] = []
  let nextExpiry = Infinity
  const due: Array<{ id: string; trash: string }> = await tx.all(
    "SELECT id, trash FROM lifecycle WHERE owner_id = ? AND purged = 0 AND trash IS NOT NULL",
    ownerId,
  )
  for (const row of due) {
    const event = JSON.parse(row.trash) as TrashEvent
    if (event.purgeAt <= now) {
      await purgeTrashed(tx, ownerId, row.id, event, now)
      expiredIds.push(row.id)
    } else nextExpiry = Math.min(nextExpiry, event.purgeAt)
  }
  return { expiredIds, nextExpiry }
}

// ---- Approved machine-derived fields -------------------------------------------------------

/** Records when the approved fields of an entry were approved and where their expiry reaches. */
export async function noteVoiceLife(tx: Executor, dreamId: string, ownerId: string, approvedAt: number, scope: "cloud" | "all"): Promise<void> {
  await tx.run("DELETE FROM dream_voice_life WHERE dream_id = ?", dreamId)
  await tx.run(
    "INSERT INTO dream_voice_life (dream_id, owner_id, approved_at, scope, expired) VALUES (?, ?, ?, ?, 0)",
    dreamId,
    ownerId,
    approvedAt,
    scope,
  )
}

// ---- Policy --------------------------------------------------------------------------------

export async function saveSettings(tx: Executor, ownerId: string, settings: PolicyState): Promise<void> {
  await tx.run("DELETE FROM replica_settings WHERE owner_id = ?", ownerId)
  await tx.run(
    "INSERT INTO replica_settings (owner_id, revision, audio_days, ai_days, ai_scope, backup_audio) VALUES (?, ?, ?, ?, ?, ?)",
    ownerId,
    settings.revision,
    settings.policy.audioDays,
    settings.policy.aiDays,
    settings.policy.aiScope,
    settings.policy.backupAudio ? 1 : 0,
  )
}

/** The account's policy as last heard from the server; the default before that. */
export async function settings(db: Executor, ownerId: string): Promise<PolicyState> {
  const row:
    | { revision: number; audio_days: 0 | 7 | 30 | 90; ai_days: 7 | 30 | 90; ai_scope: "cloud" | "all"; backup_audio: number }
    | undefined = await db.get("SELECT revision, audio_days, ai_days, ai_scope, backup_audio FROM replica_settings WHERE owner_id = ?", ownerId)
  if (row === undefined) return defaultSettings
  return {
    revision: row.revision,
    policy: {
      audioDays: row.audio_days,
      aiDays: row.ai_days,
      aiScope: row.ai_scope,
      backupAudio: row.backup_audio === 1,
    },
  }
}

/** Run once, when these tables are created. Approvals made before carried the default scope and duration. */
export async function backfill(tx: Executor): Promise<void> {
  await tx.run(
    `INSERT INTO dream_voice_life (dream_id, owner_id, approved_at, scope, expired)
     SELECT dream_id, owner_id, expires_at - ?, 'cloud', CASE WHEN expires_at <= ? THEN 1 ELSE 0 END FROM dream_voice`,
    30 * DAY_MS,
    Date.now(),
  )
}
