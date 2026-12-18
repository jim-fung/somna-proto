import type { Database } from "@tursodatabase/database-wasm"
import { normalizeTags, prepareEntry, type Dream } from "../../domain/src/dream.ts"
import type { VoiceApproval, VoiceItem, VoicePatch, VoiceStart } from "../../domain/src/voice.ts"
import { JournalError } from "./errors.ts"
import { readFields, seal, unseal } from "./content.ts"
import { clockUncertain, retentionNow } from "./retentionClock.ts"
import { TRASH_MS } from "../../domain/src/retention.ts"
import type { SyncOperation } from "../../domain/src/sync.ts"
import { noteVoiceLife, setLifecycle, settings } from "./lifecycle.ts"
import * as replicaQueue from "./replicaQueue.ts"
import { applySave, assertOwner, readDreamVoice, readReceipt, toReceipt, type Executor, type Tx } from "./store.ts"
import { generateVoiceKey, openChunk, sealChunk, toBytes, voiceKeyName, type VoiceKeys } from "./voiceKeys.ts"

/** One checkpoint is small; these bounds stop a runaway buffer from filling the phone. */
const MAX_CHUNK_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_BYTES = 96 * 1024 * 1024
const DAY_MS = 86_400_000

interface RecordingRow {
  id: string
  owner_id: string
  created_at: number
  updated_at: number
  mime: string
  duration_ms: number
  playable_ms: number | null
  chunks: number
  bytes: number
  revision: number
  state: string
  interrupted: number
  tags: string
  notes: string
  transcript: string
  tone: string
  tone_approved: number
  analysis_until: number | null
  review: string
}

const COLUMNS =
  "id, owner_id, created_at, updated_at, mime, duration_ms, chunks, bytes, revision, state, interrupted, tags, notes, transcript, tone, tone_approved, analysis_until, review, playable_ms"

const toItem = (row: RecordingRow): VoiceItem => ({
  id: row.id,
  createdAt: row.created_at,
  mime: row.mime,
  durationMs: row.duration_ms,
  ...(row.playable_ms === null ? {} : { playableMs: row.playable_ms }),
  chunks: row.chunks,
  bytes: row.bytes,
  revision: row.revision,
  state: row.state === "kept" ? "kept" : "draft",
  interrupted: row.interrupted === 1,
  tags: JSON.parse(row.tags) as string[],
  notes: row.notes,
  ...(clockUncertain() || row.analysis_until !== null && row.analysis_until <= retentionNow()
    ? { transcript: "", tone: "", toneApproved: false }
    : { transcript: row.transcript, tone: row.tone, toneApproved: row.tone_approved === 1,
        ...(row.review ? { review: JSON.parse(row.review) } : {}) }),
  ...(row.analysis_until === null ? {} : { analysisUntil: row.analysis_until }),
})

/** A kept recording as it arrives from the server: the same fields, immutable. */
export type RemoteRecording = Readonly<Omit<VoiceItem, "tags" | "analysisUntil">> & {
  readonly tags: ReadonlyArray<string>
  readonly analysisUntil?: number
}

/** The review column arrived after the original content encryption migration. */
async function openRecording(ownerId: string, row: RecordingRow): Promise<RecordingRow> {
  const values = await readFields(ownerId, "recordings", row.id, row)
  values.review = await unseal(ownerId, "recordings", row.id, "review", row.review)
  return values
}

/** The recording when it is this account's. Another account's is indistinguishable from a missing one. */
async function readOwned(db: Executor, ownerId: string, id: string): Promise<RecordingRow | null> {
  const row: RecordingRow | undefined = await db.get(`SELECT ${COLUMNS} FROM recordings WHERE id = ?`, id)
  if (!row) return null
  if (row.owner_id !== ownerId) throw new JournalError("conflict")
  return openRecording(ownerId, row)
}

/**
 * Past its analysis deadline a recording keeps its audio, tags and notes, and
 * loses only what a processor produced. Invalidate editors with stale suggestions.
 */
export async function expireGenerated(db: Executor, ownerId: string): Promise<void> {
  await db.run(
    "UPDATE recordings SET transcript = '', tone = '', tone_approved = 0, review = '', revision = revision + 1 WHERE owner_id = ? AND analysis_until <= ? AND (transcript <> '' OR tone <> '' OR tone_approved <> 0)",
    ownerId,
    retentionNow(),
  )
}

export async function begin(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, start: VoiceStart): Promise<VoiceItem> {
  const existing = await readOwned(db, ownerId, start.id)
  const name = voiceKeyName(ownerId, start.id)
  if (existing) {
    // A repeated begin. A recording with no audio yet can still get its key back.
    if (existing.chunks === 0 && (await keys.get(name)) === null) await keys.put(name, await generateVoiceKey())
    return toItem(existing)
  }
  // The key is kept first: a key without a recording protects nothing, while a
  // recording without a key could never be read.
  await keys.put(name, await generateVoiceKey())
  try {
    return await db
      .transactionAsync(async (tx: Tx) => {
        await assertOwner(tx, epoch)
        const now = Date.now()
        await tx.run(
          `INSERT INTO recordings (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', NULL)`,
          start.id,
          ownerId,
          start.createdAt,
          now,
          start.mime,
          0,
          0,
          0,
          1,
          "draft",
          1,
          await seal(ownerId, "recordings", start.id, "tags", JSON.stringify(normalizeTags(start.tags))),
          "",
          "",
          "",
          0,
          start.live ? retentionNow() + 30 * 86_400_000 : null,
        )
        return toItem((await readOwned(tx, ownerId, start.id)) as RecordingRow)
      })
      .immediate()
  } catch (cause) {
    await keys.remove(name).catch(() => undefined)
    throw cause
  }
}

/** Stores checkpoint `sequence` and answers the recording. A repeated sequence is already stored. */
export async function append(
  db: Database,
  epoch: number,
  keys: VoiceKeys,
  ownerId: string,
  id: string,
  sequence: number,
  data: Uint8Array,
  durationMs: number,
): Promise<VoiceItem> {
  const before = await readOwned(db, ownerId, id)
  if (!before) throw new JournalError("conflict")
  if (sequence < before.chunks) return toItem(before)
  if (sequence !== before.chunks) throw new JournalError("invalid")
  if (before.state !== "draft") throw new JournalError("conflict")
  if (data.byteLength > MAX_CHUNK_BYTES || before.bytes + data.byteLength > MAX_TOTAL_BYTES) throw new JournalError("quota")
  const key = await keys.get(voiceKeyName(ownerId, id))
  if (key === null) throw new JournalError("storage")
  const sealed = await sealChunk(key, ownerId, id, sequence, toBytes(data))
  return db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const row = await readOwned(tx, ownerId, id)
      if (!row || row.state !== "draft" || row.chunks !== sequence) throw new JournalError("conflict")
      const now = Date.now()
      await tx.run("INSERT INTO voice_chunks (recording_id, sequence, data, bytes, created_at) VALUES (?, ?, ?, ?, ?)", id, sequence, sealed, sealed.length, now)
      await tx.run(
        "UPDATE recordings SET chunks = ?, bytes = ?, duration_ms = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ?",
        sequence + 1,
        row.bytes + data.byteLength,
        Math.max(row.duration_ms, durationMs),
        now,
        id,
        ownerId,
      )
      return toItem((await readOwned(tx, ownerId, id)) as RecordingRow)
    })
    .immediate()
}

const PATCH_COLUMNS = {
  durationMs: "duration_ms",
  playableMs: "playable_ms",
  interrupted: "interrupted",
  tags: "tags",
  notes: "notes",
  transcript: "transcript",
  tone: "tone",
  toneApproved: "tone_approved",
  analysisUntil: "analysis_until",
} as const

/** Edits a draft or a kept recording's details against the revision the caller saw. */
export async function update(
  db: Database,
  epoch: number,
  ownerId: string,
  id: string,
  patch: VoicePatch,
  expectedRevision: number,
): Promise<VoiceItem> {
  const sets: Array<string> = []
  const values: Array<unknown> = []
  if (patch.review || patch.transcript !== undefined) {
    sets.push("review = ?")
    // Never transfer a personal-text decision onto a newly generated transcript.
    values.push(await seal(ownerId, "recordings", id, "review", patch.review ? JSON.stringify(patch.review) : ""))
  }
  for (const field of Object.keys(PATCH_COLUMNS) as Array<keyof typeof PATCH_COLUMNS>) {
    const value = field === "analysisUntil" && patch.analysisUntil !== undefined
      ? Math.min(patch.analysisUntil, retentionNow() + 30 * DAY_MS) : patch[field]
    if (value === undefined) continue
    sets.push(`${PATCH_COLUMNS[field]} = ?`)
    const stored = field === "tags" ? JSON.stringify(normalizeTags(value as readonly string[])) : typeof value === "boolean" ? (value ? 1 : 0) : value
    values.push(typeof stored === "string" ? await seal(ownerId, "recordings", id, PATCH_COLUMNS[field], stored) : stored)
  }
  return db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      await expireGenerated(tx, ownerId)
      const row = await readOwned(tx, ownerId, id)
      if (!row) throw new JournalError("conflict")
      if (clockUncertain() && (patch.analysisUntil || patch.transcript || patch.tone || patch.toneApproved)) throw new JournalError("conflict")
      if (row.analysis_until !== null && (
        (patch.analysisUntil !== undefined && patch.analysisUntil > row.analysis_until) ||
        (row.analysis_until <= retentionNow() && (patch.transcript || patch.tone || patch.toneApproved))
      )) throw new JournalError("conflict")
      if (sets.length > 0) {
        const result = await tx.run(
          `UPDATE recordings SET ${sets.join(", ")}, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?`,
          ...values,
          Date.now(),
          id,
          ownerId,
          expectedRevision,
        )
        if (result.changes !== 1) throw new JournalError("conflict")
        // A change to a kept recording is published; a draft stays on this phone.
        if (row.state === "kept") await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID())
      }
      return toItem((await readOwned(tx, ownerId, id)) as RecordingRow)
    })
    .immediate()
}

/** Only Keep may remove a broken tail. Recheck the same contiguous, readable prefix under the revision fence. */
export async function keep(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, id: string,
  expectedRevision: number, playableMs?: number): Promise<VoiceItem> {
  const prior = await readOwned(db, ownerId, id)
  // A lost Keep reply can be checked without repeating its publication.
  if (prior?.state === "kept" && prior.revision === expectedRevision + 1 &&
      (playableMs === undefined || playableMs === prior.playable_ms)) return toItem(prior)
  if (!prior || prior.state !== "draft" || prior.revision !== expectedRevision) throw new JournalError("conflict")
  const duration = playableMs ?? prior.playable_ms
  if (!duration) throw new JournalError("invalid")
  const prefix = await audio(db, keys, ownerId, id)
  if (!prefix.data.length) throw new JournalError("invalid")
  const partial = prefix.chunks !== prior.chunks || duration + 250 < prior.duration_ms
  return db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      await expireGenerated(tx, ownerId)
      const result = await tx.run(
        `UPDATE recordings SET state = 'kept', interrupted = ?, playable_ms = ?, bytes = ?, chunks = ?,
         revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ? AND revision = ?`,
        partial ? 1 : prior.interrupted,
        duration,
        prefix.data.length,
        prefix.chunks,
        Date.now(),
        id,
        ownerId,
        expectedRevision,
      )
      if (result.changes !== 1) throw new JournalError("conflict")
      if (partial) await tx.run("DELETE FROM voice_chunks WHERE recording_id = ? AND sequence >= ?", id, prefix.chunks)
      // Committed with the Keep: this recording is what the replica will publish.
      await replicaQueue.noteMedia(tx, ownerId, id, true)
      await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID())
      return toItem((await readOwned(tx, ownerId, id)) as RecordingRow)
    })
    .immediate()
}

/**
 * A kept recording as another device made it. Its details arrive now and the
 * audio only when it is downloaded. Local audio stays as it is, and so does a
 * local draft, which is this phone's alone.
 */
export async function installRemote(tx: Executor, ownerId: string, item: RemoteRecording): Promise<void> {
  const row = await readOwned(tx, ownerId, item.id)
  const tags = JSON.stringify(normalizeTags(item.tags))
  const review = item.review ? JSON.stringify(item.review) : ""
  const storedReview = () => seal(ownerId, "recordings", item.id, "review", review)
  const protectedValues = () => Promise.all([
    seal(ownerId, "recordings", item.id, "tags", tags),
    seal(ownerId, "recordings", item.id, "notes", item.notes),
    seal(ownerId, "recordings", item.id, "transcript", item.transcript),
    seal(ownerId, "recordings", item.id, "tone", item.tone),
  ])
  if (!row) {
    await tx.run(
      `INSERT INTO recordings (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id,
      ownerId,
      item.createdAt,
      Date.now(),
      item.mime,
      item.durationMs,
      0,
      item.bytes,
      1,
      "kept",
      item.interrupted ? 1 : 0,
      ...await protectedValues(),
      item.toneApproved ? 1 : 0,
      item.analysisUntil ?? null,
      await storedReview(),
      item.playableMs ?? null,
    )
    await replicaQueue.noteMedia(tx, ownerId, item.id, false)
    return
  }
  if (row.state !== "kept") return
  if (row.playable_ms === (item.playableMs ?? null) && !!row.interrupted === item.interrupted &&
    row.review === review && row.tags === tags && item.notes === row.notes && item.transcript === row.transcript &&
    item.tone === row.tone && item.toneApproved === !!row.tone_approved &&
    (item.analysisUntil ?? null) === row.analysis_until && item.bytes === row.bytes &&
    item.mime === row.mime && item.durationMs === row.duration_ms) return
  const now = Date.now()
  if (row.chunks > 0) {
    // The audio here is the truth about size and length; only the details follow the server.
    await tx.run(
      `UPDATE recordings SET tags = ?, notes = ?, transcript = ?, tone = ?, tone_approved = ?, analysis_until = ?, review = ?,
         interrupted = ?, playable_ms = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ?`,
      ...await protectedValues(),
      item.toneApproved ? 1 : 0,
      item.analysisUntil ?? null,
      await storedReview(),
      item.interrupted ? 1 : 0,
      item.playableMs ?? null,
      now,
      item.id,
      ownerId,
    )
    return
  }
  await tx.run(
    `UPDATE recordings SET mime = ?, duration_ms = ?, bytes = ?, tags = ?, notes = ?, transcript = ?, tone = ?, tone_approved = ?, analysis_until = ?, review = ?,
       interrupted = ?, playable_ms = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND owner_id = ?`,
    item.mime,
    item.durationMs,
    item.bytes,
    ...await protectedValues(),
    item.toneApproved ? 1 : 0,
    item.analysisUntil ?? null,
    await storedReview(),
    item.interrupted ? 1 : 0,
    item.playableMs ?? null,
    now,
    item.id,
    ownerId,
  )
}

/** The recording as stored right now, inside or outside a transaction. No expiry pass. */
export const current = (db: Executor, ownerId: string, id: string): Promise<VoiceItem | null> =>
  readOwned(db, ownerId, id).then((row) => (row ? toItem(row) : null))

export async function list(db: Tx, ownerId: string): Promise<VoiceItem[]> {
  await expireGenerated(db, ownerId)
  const rows: RecordingRow[] = await db.all(`SELECT ${COLUMNS} FROM recordings WHERE owner_id = ? ORDER BY created_at DESC, id`, ownerId)
  return Promise.all(rows.map(async row => toItem(await openRecording(ownerId, row))))
}

export async function get(db: Tx, ownerId: string, id: string): Promise<VoiceItem | null> {
  await expireGenerated(db, ownerId)
  const row = await readOwned(db, ownerId, id)
  return row ? toItem(row) : null
}

/** The contiguous prefix that is stored and readable, in order. */
export async function audio(db: Database, keys: VoiceKeys, ownerId: string, id: string): Promise<{ mime: string; data: Uint8Array<ArrayBuffer>; chunks: number }> {
  const row = await readOwned(db, ownerId, id)
  // Incoming parts stay private until the complete transfer is authorized.
  if (!row || row.chunks === 0) throw new JournalError("conflict")
  const key = await keys.get(voiceKeyName(ownerId, id))
  if (key === null) throw new JournalError("storage")
  const chunks: Array<{ sequence: number; data: unknown }> = await db.all(
    "SELECT sequence, data FROM voice_chunks WHERE recording_id = ? ORDER BY sequence",
    id,
  )
  const parts: Array<Uint8Array> = []
  let expected = 0
  for (const chunk of chunks) {
    if (chunk.sequence !== expected) break
    try {
      parts.push(await openChunk(key, ownerId, id, expected, toBytes(chunk.data)))
    } catch (error) {
      if (!parts.length) throw error
      break
    }
    expected += 1
  }
  if (row.state === "kept" && expected !== row.chunks) throw new JournalError("storage")
  const data = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    data.set(part, offset)
    offset += part.length
  }
  return { mime: row.mime, data, chunks: expected }
}

/**
 * One transaction commits the approved words and tags, the approved machine
 * fields with their own deadline, and the removal of the audio. If the entry
 * cannot be saved nothing is removed. A repeated operation id answers with the
 * original result; the same id with other input is refused.
 */
export async function confirm(
  db: Database,
  epoch: number,
  keys: VoiceKeys,
  ownerId: string,
  id: string,
  expectedRevision: number,
  operationId: string,
  text: string,
  tags: ReadonlyArray<string>,
  approval: VoiceApproval | undefined,
  moveToTrash = false,
): Promise<Dream> {
  if (moveToTrash && approval) throw new JournalError("invalid")
  const prepared = prepareEntry({ text, tags })
  // Words, tags, or approved machine fields: an approval alone is an entry.
  if (prepared === null && approval === undefined) throw new JournalError("invalid")
  const entry = { text: prepared?.text ?? "", tags: prepared?.tags ?? [] }
  // Bind the receipt to the exact decision without retaining a second copy
  // of generated words or tone after their expiry.
  const decision = JSON.stringify([id, expectedRevision, entry.text, entry.tags, approval ? [
    approval.transcript, approval.tone, approval.days, approval.scope, approval.policyRevision
  ] : null])
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(decision))
  const canonical = (moveToTrash ? "trash.v2." : "v2.") + btoa(String.fromCharCode(...new Uint8Array(digest)))
  const dream = await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const prior: { input: string } | undefined = await tx.get(
        "SELECT input FROM voice_receipts WHERE owner_id = ? AND operation_id = ?",
        ownerId,
        operationId,
      )
      const receipt = await readReceipt(tx, ownerId, operationId)
      if (prior) {
        const sealed = await unseal(ownerId, "voice_receipts", operationId, "input", prior.input)
        let recorded = sealed
        try {
          const parsed: unknown = JSON.parse(sealed)
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) &&
            typeof (parsed as { d?: unknown }).d === "string") recorded = (parsed as { d: string }).d
        } catch { /* a receipt sealed before origins kept the canonical text itself */ }
        if (recorded !== canonical || !receipt) throw new JournalError("operation_mismatch")
        const original = toReceipt(receipt)
        const voice = await readDreamVoice(tx, ownerId, original.id, retentionNow())
        return voice === undefined ? original : { ...original, voice }
      }
      // A plain journal save already used this operation id.
      if (receipt) throw new JournalError("operation_mismatch")
      const row = await readOwned(tx, ownerId, id)
      if (!row || row.revision !== expectedRevision) throw new JournalError("conflict")
      if (moveToTrash && row.state !== "kept") throw new JournalError("conflict")
      const current = approval === undefined ? undefined : await settings(tx, ownerId)
      if (approval?.policyRevision !== undefined && approval.policyRevision !== current?.revision) {
        throw new JournalError("conflict")
      }
      if (approval && (clockUncertain() || !row.analysis_until || row.analysis_until <= retentionNow())) throw new JournalError("conflict")
      // What this approval copied from the account's defaults as they stood
      // here. A scope or duration the person chose is left out, so the server
      // can keep it even when the policy has since moved on.
      const origin: NonNullable<SyncOperation["approval"]> | undefined = approval === undefined || current === undefined ? undefined : {
        revision: current.revision,
        ...(approval.days === current.policy.aiDays ? { days: approval.days } : {}),
        ...(approval.scope === undefined || approval.scope === current.policy.aiScope
          ? { scope: approval.scope ?? current.policy.aiScope } : {}),
      }
      const recorded = origin === undefined
        ? canonical
        : JSON.stringify({ d: canonical, o: origin })

      const saved = await applySave(tx, epoch, ownerId, {
        operationId,
        id: row.id,
        text: entry.text,
        tags: entry.tags,
        createdAt: row.created_at,
        baseRevision: 0,
      })
      const committedAt = retentionNow()
      let voice: Dream["voice"] | undefined
      if (approval !== undefined) {
        // Where the expiry reaches comes from the approval, else from the
        // account's policy. The default reaches the cloud alone.
        const policy: { ai_scope: "cloud" | "all" } | undefined = await tx.get(
          "SELECT ai_scope FROM replica_settings WHERE owner_id = ?",
          ownerId,
        )
        const scope: "cloud" | "all" = approval.scope ?? (policy?.ai_scope === "all" ? "all" : "cloud")
        voice = { transcript: approval.transcript, tone: approval.tone, expiresAt: committedAt + approval.days * DAY_MS, approvedAt: committedAt, scope }
        await tx.run(
          "INSERT INTO dream_voice (dream_id, owner_id, transcript, tone, expires_at) VALUES (?, ?, ?, ?, ?)",
          saved.id,
          ownerId,
          await seal(ownerId, "dream_voice", saved.id, "transcript", voice.transcript),
          await seal(ownerId, "dream_voice", saved.id, "tone", voice.tone),
          voice.expiresAt,
        )
        // The deadline starts at this first approval. No later edit moves it.
        await noteVoiceLife(tx, saved.id, ownerId, committedAt, scope)
      }
      await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", id)
      await tx.run("DELETE FROM recordings WHERE id = ? AND owner_id = ?", id, ownerId)
      // The audio is gone for good here, and the entry just saved tells the server so.
      await replicaQueue.queueWipe(tx, ownerId, id, row.created_at)
      // Local confirmation receipts can share the same item revision on
      // different devices. Their server operations must remain distinct.
      if (moveToTrash) {
        // Keep only the personal remainder under its original ID. The wipe
        // and its matching trash event must both commit or both roll back.
        const eventId = crypto.randomUUID()
        await setLifecycle(tx, ownerId, id, { trash: { eventId, deletedAt: committedAt, purgeAt: committedAt + TRASH_MS } })
        await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID(), undefined, false,
          { kind: "trash", eventId, at: committedAt })
      } else {
        await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID())
      }
      await replicaQueue.dropMedia(tx, ownerId, id)
      await tx.run(
        "INSERT INTO voice_receipts (owner_id, operation_id, recording_id, dream_id, input, confirmed_at) VALUES (?, ?, ?, ?, ?, ?)",
        ownerId,
        operationId,
        id,
        saved.id,
        await seal(ownerId, "voice_receipts", operationId, "input", recorded),
        committedAt,
      )
      return voice === undefined ? saved : { ...saved, voice }
    })
    .immediate()
  // Repeat on receipt replay too. The SQL commit and IndexedDB cannot be atomic.
  await finishRemoval(keys, ownerId, id)
  return dream
}

export async function finishRemoval(keys: VoiceKeys, ownerId: string, id: string): Promise<void> {
  const name = voiceKeyName(ownerId, id)
  try {
    await keys.remove(name)
    if (await keys.get(name)) throw new JournalError("cleanup_pending")
  } catch {
    throw new JournalError("cleanup_pending")
  }
}

/** Removes the audio and its key. A recording that is already gone leaves nothing to do. */
export async function discard(db: Database, epoch: number, keys: VoiceKeys, ownerId: string, id: string, expectedRevision: number): Promise<void> {
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      const row = await readOwned(tx, ownerId, id)
      if (!row) return
      if (row.revision !== expectedRevision) throw new JournalError("conflict")
      await tx.run("DELETE FROM voice_chunks WHERE recording_id = ?", id)
      await tx.run("DELETE FROM recordings WHERE id = ? AND owner_id = ?", id, ownerId)
      await replicaQueue.dropMedia(tx, ownerId, id)
      // A kept recording may have reached the server. Its removal is published
      // and takes the place of any upload still queued. A discarded draft never left.
      if (row.state === "kept") {
        await replicaQueue.queueWipe(tx, ownerId, id, row.created_at)
        await replicaQueue.enqueue(tx, ownerId, id, crypto.randomUUID())
      }
    })
    .immediate()
  await finishRemoval(keys, ownerId, id)
}

/** A key outliving its recording protects nothing, so it is dropped. */
export async function reconcileKeys(db: Database, keys: VoiceKeys): Promise<void> {
  for (const name of await keys.names()) {
    const parsed: unknown = JSON.parse(name)
    const id = Array.isArray(parsed) ? parsed[1] : undefined
    const row = typeof id === "string" ? await db.get("SELECT 1 AS kept FROM recordings WHERE id = ?", id) : undefined
    if (!row) await keys.remove(name)
  }
}
