/**
 * The local half of synchronization: what this phone still has to send, what
 * the server has answered, and which audio is here. All of it lives in the
 * journal database and changes in the same transactions as the journal itself.
 *
 * The page's coordinator does the talking: it reads `state`, uploads, and
 * feeds back pages and acknowledgements. Nothing here opens a connection.
 */
import { Schema } from "effect"
import { rebaselineTraining } from "./trainingStore.ts"
import type { Database } from "@tursodatabase/database-wasm"
import { DREAM_LIMITS, mergeTags, type Dream } from "../../domain/src/dream.ts"
import { DAY_MS, TRASH_MS, type PolicyState, type TrashAction, type TrashItem } from "../../domain/src/retention.ts"
import { checkpoint, clockUncertain, refreshAfterClockRepair, retentionNow } from "./retentionClock.ts"
import { ApprovalOrigin, type ApprovalDecision, staleDefaults, MAX_VOICE_BYTES, PART_BYTES, type DownloadStep, type ChangePage, type MediaState, type ReplicaState, type SyncOperation, type SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import { JournalError } from "./errors.ts"
import { readFields, seal, unseal } from "./content.ts"
import {
  isSetAside,
  lifecycleOf,
  purgeDream,
  purgeTrashed,
  saveSettings,
  setLifecycle,
  settings as readSettings,
} from "./lifecycle.ts"
import * as replicaQueue from "./replicaQueue.ts"
import { applyRemoteDream, assertOwner, guarded, expireDreamVoice, readStoredDream, type Executor, type Tx } from "./store.ts"
import { finishRemoval, current, expireGenerated, installRemote } from "./voiceStore.ts"
import { generateVoiceKey, sealChunk, toBytes, voiceKeyName, type VoiceKeys } from "./voiceKeys.ts"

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

/** Everything of `id` that holds content goes, and a tombstone keeps the id from ever coming back. */
async function purgeAll(tx: Tx, ownerId: string, id: string, wiped: Array<string>): Promise<void> {
  await purgeDream(tx, ownerId, id)
  await removeKept(tx, ownerId, id, wiped)
  // Whatever was still queued for it is stale now.
  await tx.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, id)
  await tx.run("DELETE FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, id)
  await replicaQueue.markWiped(tx, ownerId, id)
  await setLifecycle(tx, ownerId, id, { purged: true, trash: null })
}

/** An approved field that expired in the cloud alone: still on this phone, never sent again. */
const withoutVoice = (dream: Dream): Dream => {
  const { voice: expired, ...rest } = dream
  void expired
  return rest
}

/** What `id` is to the server right now, read from the local rows. Null when there is nothing to send. */
async function valueOf(db: Executor, ownerId: string, id: string): Promise<SyncValue | null> {
  const entity = await entityOf(db, ownerId, id)
  const wiped = entity !== undefined && entity.wiped === 1
  const life = await lifecycleOf(db, ownerId, id)
  // Deleted for good. From here on only the tombstone travels, whatever is asked of this id.
  if (life !== undefined && life.purged === 1) return { dream: null, recording: null, wiped: true }
  const stored = await readStoredDream(db, ownerId, id)
  if (stored) {
    // An approved field that expired in the cloud alone, or by this phone's own clock, stays here as private and is never sent again.
    const expired = life?.ai_expired === 1 || stored.voice?.localOnly || (stored.voice !== undefined && stored.voice.expiresAt <= retentionNow())
    return { dream: expired ? withoutVoice(stored) : stored, recording: null, wiped }
  }
  const recording = await current(db, ownerId, id)
  // A draft never leaves this phone, so it is never something to send.
  if (recording && recording.state === "kept") {
    // Neither the number of local encrypted pieces nor the worker revision
    // belongs to the synchronized review. They vary with download preferences.
    return { dream: null, recording: { ...recording, chunks: 0, revision: 1 }, wiped }
  }
  return wiped ? { dream: null, recording: null, wiped: true } : null
}

const Receipt = Schema.Struct({ d: Schema.String, o: Schema.optionalKey(ApprovalOrigin) })

// The operation that sealed the approval can differ from the latest edit
// in the outbox. Authenticate using the original receipt's own identity.
async function approvalReceipt(db: Executor, owner: string, id: string) {
  const row = await db.get(
    "SELECT operation_id, input FROM voice_receipts WHERE owner_id = ? AND dream_id = ? ORDER BY confirmed_at DESC LIMIT 1", owner, id)
  if (!row) return
  const key: string = row.operation_id
  const value = await unseal(owner, "voice_receipts", key, "input", row.input)
  const receipt = value.startsWith("{") ? Schema.decodeUnknownSync(Receipt)(JSON.parse(value)) : { d: value }
  return { key, ...receipt }
}

async function updateOrigin(db: Executor, owner: string, receipt: { key: string; d: string }, origin?: ApprovalOrigin) {
  const input = JSON.stringify({ d: receipt.d, o: origin })
  await db.run("UPDATE voice_receipts SET input = ? WHERE owner_id = ? AND operation_id = ?",
    await seal(owner, "voice_receipts", receipt.key, "input", input), owner, receipt.key)
}

function approvalDecision(dream: NonNullable<SyncValue["dream"]>, operationId: string, origin: ApprovalOrigin, state: PolicyState): ApprovalDecision | undefined {
  const voice = dream.voice
  if (!voice?.approvedAt || !staleDefaults(origin, state)) return
  const days = (voice.expiresAt - voice.approvedAt) / DAY_MS
  if (days !== 7 && days !== 30 && days !== 90) throw new JournalError("invalid")
  const scope = voice.scope ?? "cloud"
  return {
    id: dream.id, operationId, createdAt: dream.createdAt, revision: state.revision,
    approvedAt: voice.approvedAt, days, scope,
    nextDays: origin.days === undefined ? days : state.policy.aiDays,
    nextScope: origin.scope === undefined ? scope : state.policy.aiScope
  }
}

/** Recheck both the outbox operation and the policy in this transaction.
 * Deciding never restarts the lifetime, even after several days offline. */
export async function decideApproval(db: Database, epoch: number, owner: string, shown: ApprovalDecision, useCurrent: boolean) {
  await db.transactionAsync(async (tx: Tx) => {
    await assertOwner(tx, epoch)
    const now = await checkpoint(tx)
    const { id } = shown
    const receipt = await approvalReceipt(tx, owner, id)
    const state = await readSettings(tx, owner)
    const op = await tx.get("SELECT operation_id FROM replica_outbox WHERE owner_id = ? AND id = ?", owner, id)
    const dream = await readStoredDream(tx, owner, id)
    if (!receipt?.o || !op || !dream?.voice || clockUncertain() || dream.voice.expiresAt <= now ||
        isSetAside(await lifecycleOf(tx, owner, id))) throw new JournalError("conflict")
    const actual = approvalDecision(dream, op.operation_id, receipt.o, state)
    if (!actual || Object.entries(actual).some(([k, v]) => shown[k as keyof ApprovalDecision] !== v)) throw new JournalError("conflict")
    const days = useCurrent ? actual.nextDays : actual.days
    const scope = useCurrent ? actual.nextScope : actual.scope
    await tx.run("UPDATE dream_voice SET expires_at = ? WHERE owner_id = ? AND dream_id = ?", actual.approvedAt + days * DAY_MS, owner, id)
    await tx.run("UPDATE dream_voice_life SET scope = ? WHERE owner_id = ? AND dream_id = ?", scope, owner, id)
    await updateOrigin(tx, owner, receipt, { revision: state.revision })
    await replicaQueue.enqueue(tx, owner, id, crypto.randomUUID())
    await expireDreamVoice(tx, owner, now)
  }).immediate()
}

/** Return the next local deadline so an open, disconnected journal also
 * refreshes on expiry. Do not copy any journal words into the timer.
 * Recently Deleted is deliberately absent: this phone never deletes on its
 * own clock, and a trash deadline it will not act on would only wake the
 * timer again and again. */
async function sweep(db: Database, epoch: number, ownerId: string) {
  return db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const now = await checkpoint(tx)
      const uncertain = clockUncertain()
      const refresh = refreshAfterClockRepair()
      const deadlines = { expiredIds: [] as string[], nextExpiry: Infinity }
      const approvals = await tx.all(
        `SELECT v.dream_id AS id, v.expires_at AS deadline FROM dream_voice v
         JOIN dream_voice_life l ON v.dream_id = l.dream_id WHERE v.owner_id = ? AND l.expired = 0`, ownerId)
      const temporary = await tx.all(
        `SELECT id, analysis_until AS deadline FROM recordings WHERE owner_id = ? AND analysis_until IS NOT NULL
         AND (transcript <> '' OR tone <> '' OR tone_approved <> 0)`, ownerId)
      for (const { id, deadline } of [...approvals, ...temporary]) {
        if (deadline <= now) deadlines.expiredIds.push(id)
        else deadlines.nextExpiry = Math.min(deadlines.nextExpiry, deadline)
      }
      if (deadlines.expiredIds.length) {
        await expireDreamVoice(tx, ownerId, now)
        await expireGenerated(tx, ownerId)
        // Never offer a previously cached version for conflict resolution
        // after its deadline. The server keeps the redacted version.
        for (const id of deadlines.expiredIds) {
          await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, id)
        }
      }
      if (uncertain || refresh) {
        for (const { id } of [...approvals, ...temporary]) if (!deadlines.expiredIds.includes(id)) deadlines.expiredIds.push(id)
      }
      // The coordinator arms a timer on the phone's clock, so send the
      // remaining duration relative to that clock, even after a correction.
      const nextExpiry = Number.isFinite(deadlines.nextExpiry) ? Date.now() + (deadlines.nextExpiry - now) : 0
      return { expiredIds: deadlines.expiredIds, nextExpiry, clockUncertain: uncertain }
    })
    .immediate()
}

/** The cursor, every unsent intent with its current value, the kept audio and the open conflicts. */
export async function state(db: Database, epoch: number, ownerId: string, keys: VoiceKeys | null): Promise<ReplicaState> {
  const deadlines = await sweep(db, epoch, ownerId)
  return guarded(db, epoch, tx => readState(tx, ownerId, deadlines, keys))
}

async function readState(db: Tx, ownerId: string, deadlines: Awaited<ReturnType<typeof sweep>>, keys: VoiceKeys | null): Promise<ReplicaState> {
  const cursor: { cursor: number } | undefined = await db.get("SELECT cursor FROM replica_cursor WHERE owner_id = ?", ownerId)
  // An action whose intent was replaced or answered no longer travels with anything.
  await db.run(
    `DELETE FROM replica_actions WHERE owner_id = ? AND NOT EXISTS (
       SELECT 1 FROM replica_outbox q WHERE q.owner_id = replica_actions.owner_id AND q.id = replica_actions.id AND q.operation_id = replica_actions.operation_id
     )`,
    ownerId,
  )
  const queued: Array<IntentRow & { version: number; wipe_pending: number; kind: string | null; event_id: string | null; at: number | null }> = await db.all(
    `SELECT q.id, q.operation_id, q.base, q.resolve, e.version, e.wipe_pending, a.kind, a.event_id, a.at FROM replica_outbox q
     JOIN replica_entities e ON e.owner_id = q.owner_id AND e.id = q.id
     LEFT JOIN replica_actions a ON a.owner_id = q.owner_id AND a.id = q.id AND a.operation_id = q.operation_id
     WHERE q.owner_id = ? ORDER BY q.created_at, q.id`,
    ownerId,
  )
  const decisions: ApprovalDecision[] = []
  const policy = await readSettings(db, ownerId)
  const pending: Array<SyncOperation> = []
  const held: Array<SyncRecord> = []
  for (const row of queued) {
    const value = await valueOf(db, ownerId, row.id)
    if (value === null) {
      // Nothing is left to send for this id, for example a recording still a draft.
      await db.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, row.id)
      continue
    }
    // A prior version without a matching restored head needs an explicit
    // decision. Version zero is reserved for these local recovery choices.
    if (row.version === 0 && row.base > 0 && (value.dream || value.recording)) {
      if (!isSetAside(await lifecycleOf(db, ownerId, row.id))) {
        held.push({ ...value, id: row.id, version: 0, ready: false, conflicts: [] })
      }
      continue
    }
    const action: TrashAction | undefined = row.kind === null
      ? undefined
      : { kind: row.kind.replace(/^(local-)?(confirmed-)?/, "") as TrashAction["kind"], eventId: row.event_id ?? "", at: row.at ?? 0,
          ...(row.kind.endsWith("confirmed-purge") ? { confirmed: true } : {}),
          ...(row.kind.startsWith("local-") ? { unpublished: true } : {}) }
    const dream = value.dream
    let approval: ApprovalOrigin | undefined
    if (dream?.voice?.approvedAt && row.resolve === 0 && !action) {
      const receipt = await approvalReceipt(db, ownerId, row.id)
      approval = receipt?.o
      if (receipt && !approval && row.wipe_pending && policy.revision > 0) {
        const days = (dream.voice.expiresAt - dream.voice.approvedAt) / DAY_MS
        if (days === 7 || days === 30 || days === 90) {
          approval = { revision: 0, days, scope: dream.voice.scope ?? "cloud" }
          await updateOrigin(db, ownerId, receipt, approval)
        }
      }
      const decision = approval && approvalDecision(dream, row.operation_id, approval, policy)
      if (decision) {
        // Send only the irreversible removal. The sealed approval and
        // original intent remain local until the user chooses the rule.
        decisions.push(decision)
        if (row.wipe_pending) pending.push({
          id: row.id, operationId: "wipe-" + row.operation_id, base: row.version === 0 ? 0 : row.base, resolve: false,
          value: { dream: null, recording: null, wiped: true }
        })
        continue
      }
    }
    pending.push({
      id: row.id,
      operationId: row.operation_id,
      base: row.version === 0 ? 0 : row.base,
      resolve: row.resolve === 1,
      value,
      ...(action === undefined ? {} : { action }),
      ...(approval === undefined ? {} : { approval }),
    })
  }
  const rows: Array<{
    id: string
    created_at: number
    bytes: number
    chunks: number
    staged: number | null
    original: number | null
    excluded: number | null
    ready: number | null
    wiped: number | null
    audio_expired: number | null
    audio_expires_at: number | null
  }> = await db.all(
    `SELECT r.id, r.created_at, r.bytes, r.chunks, m.original, m.excluded, e.ready, e.wiped, l.audio_expired, l.audio_expires_at,
       CASE WHEN m.transfer IS NOT NULL THEN (SELECT count(*) FROM voice_chunks c WHERE c.recording_id = r.id) END AS staged
     FROM recordings r
     LEFT JOIN replica_media m ON m.owner_id = r.owner_id AND m.id = r.id
     LEFT JOIN replica_entities e ON e.owner_id = r.owner_id AND e.id = r.id
     LEFT JOIN lifecycle l ON l.owner_id = r.owner_id AND l.id = r.id
     WHERE r.owner_id = ? AND r.state = 'kept'
     ORDER BY r.created_at DESC, r.id`,
    ownerId,
  )
  const media: Array<MediaState> = rows.map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    bytes: row.bytes,
    local: row.chunks > 0,
    ...(row.staged == null ? {} : { received: Math.min(row.staged * PART_BYTES, row.bytes) }),
    original: row.original === null || row.original === 1,
    ready: row.ready === 1 && row.wiped !== 1 && row.audio_expired !== 1,
    excluded: row.excluded === 1,
    // Expired in the cloud: never uploaded again, and never fetched again either.
    ...(row.audio_expired === 1 ? { expired: true } : {}),
    ...(row.audio_expires_at == null ? {} : { expiresAt: row.audio_expires_at }),
  }))
  const open: Array<{ id: string; record: string }> = await db.all(
    `SELECT c.id, c.record FROM replica_conflicts c
     WHERE c.owner_id = ? AND NOT EXISTS (
       SELECT 1 FROM lifecycle l WHERE l.owner_id = c.owner_id AND l.id = c.id AND (l.trash IS NOT NULL OR l.purged = 1)
     )
     ORDER BY c.id`,
    ownerId,
  )
  // A committed SQL deletion alone cannot confirm the separate IndexedDB cleanup.
  const receipts: Array<{ id: string; recordedAt: number; pending: number; absent: number }> = await db.all(
    `SELECT e.id, e.removed_recording_at AS recordedAt, e.wipe_pending AS pending,
      (NOT EXISTS (SELECT 1 FROM recordings WHERE id = e.id) AND
       NOT EXISTS (SELECT 1 FROM voice_chunks WHERE recording_id = e.id)) AS absent
     FROM replica_entities e WHERE owner_id = ? AND wiped = 1 AND removed_recording_at IS NOT NULL
     ORDER BY removed_recording_at DESC, id`, ownerId,
  )
  const names = receipts.length && keys ? await keys.names().then(names => new Set(names)).catch(() => null) : null
  if (keys && names) {
    for (const row of receipts) {
      const key = voiceKeyName(ownerId, row.id)
      if (!row.absent || !names.has(key)) continue
      // Only retry a stranded key after the durable wipe, never a current copy.
      try {
        await finishRemoval(keys, ownerId, row.id)
        names.delete(key)
      } catch { /* Leave this device unconfirmed. */ }
    }
  }
  const comparisons: Array<SyncRecord> = []
  if (!deadlines.clockUncertain) {
    for (const row of open) {
      const stored = JSON.parse(await unseal(ownerId, "replica_conflicts", row.id, "record", row.record)) as SyncRecord
      // Never write a local alternative into the sealed server comparison.
      // Show the pending edit for context until the server rebases it.
      const edit = pending.find(op => op.id === row.id)
      comparisons.push(edit ? { ...stored, conflicts: [edit.value, ...stored.conflicts] } : stored)
    }
  }
  return {
    ...deadlines,
    decisions,
    wipes: receipts.map(row => ({
      id: row.id, recordedAt: row.recordedAt, pending: row.pending === 1,
      local: row.absent === 1 && names !== null && !names.has(voiceKeyName(ownerId, row.id)),
    })),
    cursor: cursor === undefined ? 0 : cursor.cursor,
    pending,
    media,
    conflicts: deadlines.clockUncertain ? [] : [...held, ...comparisons],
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
  const life = record.life
  const local = await lifecycleOf(tx, ownerId, record.id)
  let isWiped = entity !== undefined && entity.wiped === 1
  let queued: { operation_id: string } | undefined = await tx.get(
    "SELECT operation_id FROM replica_outbox WHERE owner_id = ? AND id = ?",
    ownerId,
    record.id,
  )

  if (entity?.version === 0 && queued) {
    // A held local item reappeared remotely. The old epoch is no basis
    // for an overwrite even when the version numbers happen to match.
    await tx.run("UPDATE replica_outbox SET base = 0, resolve = 0 WHERE owner_id = ? AND id = ? AND base > 0", ownerId, record.id)
  }
  if (record.dream?.voice?.approvedAt && queued === undefined) {
    const receipt = await approvalReceipt(tx, ownerId, record.id)
    if (receipt?.o) await updateOrigin(tx, ownerId, receipt)
  }
  if (record.wiped && entity?.wiped === 1) {
    await tx.run("UPDATE replica_entities SET wipe_pending = 0 WHERE owner_id = ? AND id = ?", ownerId, record.id)
  }
  // A permanent deletion heard from the server is final. It wins over anything still pending here.
  if (life?.purged === true) {
    await purgeAll(tx, ownerId, record.id, wiped)
    await replicaQueue.setEntity(tx, ownerId, record.id, { version: record.version, wiped: true, ready: false })
    return
  }

  if (record.wiped) {
    isWiped = true
    // Pull runs before push. Carry unsent personal annotations across an
    // approval before removing the recording. A discard has no dream.
    if (queued && record.dream && !life?.trash && !local?.purged && !local?.trash) {
      const review = await current(tx, ownerId, record.id)
      if (review?.state === "kept") {
        const approved = record.dream
        const notes = review.notes.trim()
        const tags = [...new Set([...approved.tags, ...review.tags])]
        if ((notes && notes !== approved.text) || tags.length > approved.tags.length) {
          // A new payload needs a fresh identity. Keep the old base so that
          // differing words become a choice alongside the approved dream.
          await applyRemoteDream(tx, ownerId, {
            ...approved,
            text: notes || approved.text,
            tags: tags.length > DREAM_LIMITS.maxTags ? review.tags : tags,
          })
          await replicaQueue.enqueue(tx, ownerId, record.id, crypto.randomUUID())
        }
      }
    }
    await removeKept(tx, ownerId, record.id, wiped)
    // An intent that also carries an entry keeps it: only its audio part is stale.
    const dream = await tx.get("SELECT owner_id FROM dreams WHERE owner_id = ? AND id = ?", ownerId, record.id)
    if (!dream && !local?.purged) {
      await tx.run("DELETE FROM replica_outbox WHERE owner_id = ? AND id = ?", ownerId, record.id)
      await tx.run("DELETE FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, record.id)
      queued = undefined
    }
  }

  // A stale local purge may have lost to an earlier restore of that event.
  if (local?.purged && !queued && record.dream) {
    await setLifecycle(tx, ownerId, record.id, { purged: false })
    isWiped = record.wiped
  }
  if (life?.trash !== undefined) {
    // Moved to Recently Deleted elsewhere. The entry leaves the journal here too and keeps the event for an exact restore or purge.
    if (!queued || !local?.purged) await setLifecycle(tx, ownerId, record.id, { trash: life.trash })
  } else if (local !== undefined && local.trash !== null && queued === undefined) {
    // Active on the server with nothing pending here: it is back in the journal.
    await setLifecycle(tx, ownerId, record.id, { trash: null })
  }

  if (life?.aiExpired === true) {
    if (life.aiScope === "all") {
      await tx.run("DELETE FROM dream_voice WHERE dream_id = ? AND owner_id = ?", record.id, ownerId)
      await tx.run("DELETE FROM dream_voice_life WHERE dream_id = ? AND owner_id = ?", record.id, ownerId)
    } else {
      // The copy on this phone stays, private to it.
      await tx.run("UPDATE dream_voice_life SET expired = 1 WHERE dream_id = ? AND owner_id = ?", record.id, ownerId)
    }
    await setLifecycle(tx, ownerId, record.id, { aiExpired: true, aiScope: life.aiScope ?? "cloud" })
  }

  // Cloud audio that expired is not uploaded or fetched again. A copy downloaded
  // here goes with it; an original made here stays until it is confirmed or discarded.
  const audioExpired = life?.audioExpired === true || local !== undefined && local.audio_expired === 1
  if (!audioExpired && (life?.audioExpiresAt !== undefined || local?.audio_expires_at != null)) {
    await setLifecycle(tx, ownerId, record.id, { audioExpiresAt: life?.audioExpiresAt ?? null })
  }
  if (audioExpired) {
    await setLifecycle(tx, ownerId, record.id, { audioExpired: true, audioExpiresAt: life?.audioExpiresAt ?? null })
    const media: { original: number } | undefined = await tx.get("SELECT original FROM replica_media WHERE owner_id = ? AND id = ?", ownerId, record.id)
    const copy: { kept: number } | undefined = await tx.get(
      "SELECT 1 AS kept FROM recordings WHERE owner_id = ? AND id = ? AND state = 'kept'",
      ownerId,
      record.id,
    )
    if (copy !== undefined && media !== undefined && media.original !== 1) {
      await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", record.id)
      await tx.run("UPDATE recordings SET chunks = 0 WHERE id = ? AND owner_id = ?", record.id, ownerId)
      await tx.run("UPDATE replica_media SET excluded = 1, transfer = NULL WHERE owner_id = ? AND id = ?", ownerId, record.id)
      wiped.push(record.id)
    }
  }

  await replicaQueue.setEntity(tx, ownerId, record.id, { version: record.version, wiped: isWiped, ready: audioExpired ? false : record.ready })
  if (record.wiped) {
    await tx.run("UPDATE replica_entities SET removed_recording_at = COALESCE(removed_recording_at, ?) WHERE owner_id = ? AND id = ?",
      record.dream?.createdAt ?? 0, ownerId, record.id)
  }
  await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, record.id)
  if (record.conflicts.length > 0 && life?.trash === undefined) {
    // The server keeps both versions under one record; the page shows them until the person chooses.
    await tx.run(
      "INSERT INTO replica_conflicts (owner_id, id, version, record) VALUES (?, ?, ?, ?)",
      ownerId,
      record.id,
      record.version,
      await seal(ownerId, "replica_conflicts", record.id, "record", JSON.stringify(record)),
    )
  }

  // A server purge already returned above. If our queued purge lost to a
  // newer event, its acknowledgement must reinstall that event's content in
  // this very transaction. There may be no later change to pull.
  if (queued === undefined) {
    if (record.dream !== null) await applyRemoteDream(tx, ownerId, record.dream, life?.aiExpired === true && life.aiScope !== "all")
    // A removed recording is never brought back, whatever arrives for it later.
    if (record.recording !== null && !isWiped) await installRemote(tx, ownerId, record.recording)
  }
}

/** Replace only the mirrored state. Drafts and wholly new offline entries
 * have never observed a server version. Old unsent work and originals
 * missing from the restored journal stay private until explicitly sent. */
async function replaceHeads(tx: Tx, ownerId: string, incoming: Map<string, SyncRecord>, wiped: string[]) {
  const rows = await tx.all(
    `SELECT e.id, e.version, e.wiped, e.wipe_pending, q.operation_id, m.original, v.expired, l.purged
     FROM replica_entities e
     LEFT JOIN replica_outbox q ON q.owner_id = e.owner_id AND q.id = e.id
     LEFT JOIN replica_media m ON m.owner_id = e.owner_id AND m.id = e.id
     LEFT JOIN dream_voice_life v ON v.owner_id = e.owner_id AND v.dream_id = e.id
     LEFT JOIN lifecycle l ON l.owner_id = e.owner_id AND l.id = e.id
     WHERE e.owner_id = ?`, ownerId)
  await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ?", ownerId)
  for (const row of rows) {
    const restored = incoming.get(row.id)
    if (restored) {
      // A replacement contradicting an acknowledged removal is unsafe.
      if (!row.operation_id && (row.purged && !restored.life?.purged || row.wiped && restored.recording)) {
        throw new JournalError("conflict")
      }
      await replicaQueue.setEntity(tx, ownerId, row.id, { version: 0 })
      // An old base number can refer to an unrelated version in this epoch.
      // Compare against an unknown base and preserve both sides on conflict.
      if (row.operation_id) await tx.run(
        "UPDATE replica_outbox SET base = 0, resolve = 0 WHERE owner_id = ? AND id = ?", ownerId, row.id)
      continue
    }
    if (row.version === 0) continue
    if (row.wipe_pending && row.operation_id) {
      // A server restored without the entry still needs the wipe fence.
      await replicaQueue.setEntity(tx, ownerId, row.id, { version: 0, ready: false })
      await tx.run("UPDATE replica_outbox SET base = 0, resolve = 0 WHERE owner_id = ? AND id = ?", ownerId, row.id)
      continue
    }
    if (row.operation_id || row.original || row.expired) {
      const value = await valueOf(tx, ownerId, row.id)
      if (value?.dream || value?.recording) {
        if (!row.operation_id) await replicaQueue.enqueue(tx, ownerId, row.id, crypto.randomUUID(), row.version)
        await replicaQueue.setEntity(tx, ownerId, row.id, { version: 0, ready: false })
        continue
      }
    }
    // A previously acknowledged mirror absent from a complete replacement
    // must not survive as a stale local dream or a playable downloaded copy.
    await purgeDream(tx, ownerId, row.id)
    await removeKept(tx, ownerId, row.id, wiped)
    for (const table of ["replica_entities", "replica_outbox", "replica_actions", "lifecycle"]) {
      await tx.run(`DELETE FROM ${table} WHERE owner_id = ? AND id = ?`, ownerId, row.id)
    }
  }
}

/** Applies a page of changes and the cursor that follows it in one commit. The policy in it is saved even with no records. */
export async function receive(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, page: ChangePage): Promise<void> {
  const wiped: Array<string> = []
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      if (page.serverNow !== undefined) await checkpoint(tx, page.serverNow)
      // A later record in the page supersedes an earlier one for the same id.
      const latest = new Map<string, SyncRecord>()
      for (const record of page.records) latest.set(record.id, record)
      if (page.baseline !== undefined) {
        if (page.more || !page.epoch) throw new JournalError("conflict")
        await rebaselineTraining(tx, ownerId, page.baseline)
        await replaceHeads(tx, ownerId, latest, wiped)
      }
      for (const record of latest.values()) await applyRecord(tx, ownerId, record, wiped)
      if (page.settings !== undefined) await saveSettings(tx, ownerId, page.settings)
      // The cursor only moves with the page it belongs to.
      await tx.run("DELETE FROM replica_cursor WHERE owner_id = ?", ownerId)
      await tx.run("INSERT INTO replica_cursor (owner_id, cursor) VALUES (?, ?)", ownerId, page.cursor)
    })
    .immediate()
  for (const id of wiped) await finishRemoval(keys, ownerId, id)
}

/** A newer draft was saved while this write was in flight. Its base may
 * advance only if it includes the changes the server returned. Otherwise
 * leave the old base for the server to compare the two edits. */
async function rebasePending(tx: Tx, ownerId: string, sent: SyncOperation, record: SyncRecord) {
  if (sent.action || sent.id !== record.id || record.conflicts.length || record.life?.purged || record.life?.trash ||
      sent.value.wiped !== record.wiped || record.version <= sent.base) return
  const next = await tx.get(
    `SELECT q.operation_id FROM replica_outbox q JOIN replica_entities e ON e.owner_id = q.owner_id AND e.id = q.id
     WHERE q.owner_id = ? AND q.id = ? AND q.base = ? AND q.resolve = 0 AND e.version = ?`,
    ownerId, record.id, sent.base, record.version,
  )
  if (!next) return
  const original = sent.value.dream
  if (original && record.dream) {
    if (original.text !== record.dream.text || original.createdAt !== record.dream.createdAt ||
        JSON.stringify(original.voice) !== JSON.stringify(record.dream.voice)) return
    const local = await readStoredDream(tx, ownerId, record.id)
    if (!local || isSetAside(await lifecycleOf(tx, ownerId, record.id))) return
    const tags = mergeTags(original.tags, record.dream.tags, local.tags)
    if (tags.length > DREAM_LIMITS.maxTags) return
    if (JSON.stringify(tags) !== JSON.stringify(local.tags)) {
      await applyRemoteDream(tx, ownerId, { ...local, tags })
      await replicaQueue.enqueue(tx, ownerId, record.id, crypto.randomUUID(), record.version)
      return
    }
  } else if (!sent.value.recording || JSON.stringify(sent.value.recording) !== JSON.stringify(record.recording)) return
  await tx.run("UPDATE replica_outbox SET base = ? WHERE owner_id = ? AND operation_id = ?", record.version, ownerId, next.operation_id)
}

/** Consume this operation only. A superseding local edit keeps its own intent. */
export async function ack(
  db: Database,
  epoch: number,
  keys: VoiceKeys,
  ownerId: string,
  operation: SyncOperation,
  record: SyncRecord,
): Promise<void> {
  const { operationId } = operation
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
        await tx.run("DELETE FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, record.id)
        await tx.run("UPDATE outbox SET state = 'done', updated_at = ? WHERE owner_id = ? AND dream_id = ? AND state = 'pending'", Date.now(), ownerId, record.id)
      }
      await applyRecord(tx, ownerId, record, wiped)
      if (!answered) await rebasePending(tx, ownerId, operation, record)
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
      // An entry in Recently Deleted, or one deleted for good, has nothing left to choose about.
      if (isSetAside(await lifecycleOf(tx, ownerId, id))) throw new JournalError("conflict")
      if (version === 0) {
        const local = await valueOf(tx, ownerId, id)
        const encode = Schema.encodeSync(SyncValue)
        if (!local || JSON.stringify(encode(value)) !== JSON.stringify(encode(local))) throw new JournalError("conflict")
        await tx.run("DELETE FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, id)
        await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID(), 0)
        return
      }
      // Even if the server version still matches, the user may have saved
      // another edit or resolved this in a different tab since opening it.
      // Compare and replace only within this write transaction.
      const current = await tx.get(
        `SELECT 1 FROM replica_conflicts c WHERE c.owner_id = ? AND c.id = ? AND c.version = ?
         AND NOT EXISTS (SELECT 1 FROM replica_outbox q WHERE q.owner_id = c.owner_id AND q.id = c.id)`,
        ownerId, id, version)
      if (!current) throw new JournalError("conflict")
      const recording = value.recording
      // Removed audio stays removed, and something must be chosen.
      if ((entity.wiped === 1 && recording !== null) || (!value.wiped && value.dream === null && recording === null)) {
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
      await tx.run("DELETE FROM replica_actions WHERE owner_id = ? AND id = ?", ownerId, id)
      await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, id)
    })
    .immediate()
  for (const id of wiped) await finishRemoval(keys, ownerId, id)
}

/** Entries in Recently Deleted, newest first. They stay until the server deletes them, or the person does. */
export async function trashList(db: Database, epoch: number, ownerId: string): Promise<TrashItem[]> {
  await sweep(db, epoch, ownerId)
  const rows: Array<{ id: string; text: string; tags: string; created_at: number; trash: string }> = await db.all(
    `SELECT d.id, d.text, d.tags, d.created_at, l.trash FROM dreams d
     JOIN lifecycle l ON l.owner_id = d.owner_id AND l.id = d.id
     WHERE d.owner_id = ? AND l.trash IS NOT NULL AND l.purged = 0`,
    ownerId,
  )
  const visible = await Promise.all(rows.map(row => readFields(ownerId, "dreams", row.id, row)))
  return visible
    .map((row) => ({
      id: row.id,
      text: row.text,
      tags: JSON.parse(row.tags) as string[],
      createdAt: row.created_at,
      trash: JSON.parse(row.trash) as TrashItem["trash"],
    }))
    .sort((a, b) => b.trash.deletedAt - a.trash.deletedAt)
}

/**
 * Moves an entry to Recently Deleted, or brings it back, or deletes it for
 * good. A restore and a purge must cite the trash event that is current now.
 * The action is queued for the server, so it also works for an entry made
 * here that the server has not seen yet.
 */
export async function trash(db: Database, epoch: number, ownerId: string, id: string, action: TrashAction): Promise<void> {
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const life = await lifecycleOf(tx, ownerId, id)
      if (life !== undefined && life.purged === 1) throw new JournalError("conflict")
      const dream: { owner_id: string } | undefined = await tx.get("SELECT owner_id FROM dreams WHERE owner_id = ? AND id = ?", ownerId, id)
      if (!dream) throw new JournalError("conflict")
      const current = life !== undefined && life.trash !== null ? (JSON.parse(life.trash) as TrashItem["trash"]) : undefined

      if (action.kind === "trash") {
        if (current) throw new JournalError("conflict")
        await setLifecycle(tx, ownerId, id, { trash: { eventId: action.eventId, deletedAt: action.at, purgeAt: action.at + TRASH_MS } })
        // An entry outside the journal has no comparison to show.
        await tx.run("DELETE FROM replica_conflicts WHERE owner_id = ? AND id = ?", ownerId, id)
      } else {
        if (!current || current.eventId !== action.eventId) throw new JournalError("conflict")
        if (action.kind === "purge") {
          // Every row that holds content goes now; only the tombstone and the queued deletion stay.
          await purgeTrashed(tx, ownerId, id, current, action.at)
          return
        }
        await setLifecycle(tx, ownerId, id, { trash: null })
      }
      await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID(), undefined, false, action)
    })
    .immediate()
}

/** The account's retention policy as last heard from the server. */
export async function settings(db: Database, ownerId: string): Promise<PolicyState> {
  return readSettings(db, ownerId)
}

/** Parts are sealed immediately but invisible to voice.audio until publication.
 * A restart resumes the same immutable transfer. An old reply cannot publish,
 * append to or remove a replacement. Only the serialized worker writes here. */
export async function download(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, id: string, step: DownloadStep): Promise<number> {
  const name = voiceKeyName(ownerId, id)
  const key = await keys.get(name)
  const next = await db.transactionAsync(async (tx: Tx) => {
    await assertOwner(tx, epoch)
    const row = await current(tx, ownerId, id)
    const entity = await entityOf(tx, ownerId, id)
    const life = await lifecycleOf(tx, ownerId, id)
    const media: { original: number; transfer: string | null } | undefined = await tx.get(
      "SELECT original, transfer FROM replica_media WHERE owner_id = ? AND id = ?", ownerId, id)
    if (!row || row.state !== "kept" || row.chunks || !row.bytes || !entity?.ready || entity.wiped ||
        life?.audio_expired || life?.purged || life?.trash || clockUncertain() || (life?.audio_expires_at ?? Infinity) <= retentionNow() ||
        !media || media.original) throw new JournalError("conflict")

    if (step.kind === "start") {
      if (step.bytes !== row.bytes || step.bytes > MAX_VOICE_BYTES) throw new JournalError("invalid")
      if (!key || media.transfer !== step.transfer) {
        await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", id)
        await tx.run("UPDATE replica_media SET transfer = ? WHERE owner_id = ? AND id = ?", step.transfer, ownerId, id)
        return 0
      }
    }
    if (!key || media.transfer !== step.transfer) throw new JournalError("conflict")
    const { n }: { n: number } = await tx.get("SELECT count(*) AS n FROM voice_chunks WHERE recording_id = ?", id)
    if (step.kind === "start") return n
    if (step.kind === "part") {
      const expected = Math.min(PART_BYTES, row.bytes - n * PART_BYTES)
      if (step.seq !== n || expected <= 0 || step.data.length !== expected) throw new JournalError("invalid")
      const sealed = await sealChunk(key, ownerId, id, n, toBytes(step.data))
      await tx.run("INSERT INTO voice_chunks (recording_id, sequence, data, bytes, created_at) VALUES (?, ?, ?, ?, ?)",
        id, n, sealed, sealed.length, Date.now())
      return n + 1
    }
    if (n !== Math.ceil(row.bytes / PART_BYTES)) throw new JournalError("conflict")
    await tx.run("UPDATE recordings SET chunks = ?, updated_at = ? WHERE id = ? AND owner_id = ?", n, Date.now(), id, ownerId)
    await tx.run("UPDATE replica_media SET transfer = NULL, excluded = 0 WHERE owner_id = ? AND id = ?", ownerId, id)
    return n
  }).immediate()
  // Only install a missing key after clearing any chunks it could never open.
  // A crash before this put leaves an empty, restartable intent.
  if (!key) await keys.put(name, await generateVoiceKey())
  return next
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
      await tx.run("UPDATE replica_media SET excluded = 1, transfer = NULL WHERE owner_id = ? AND id = ?", ownerId, id)
    })
    .immediate()
  await finishRemoval(keys, ownerId, id)
}
