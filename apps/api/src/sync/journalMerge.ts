import { Schema } from "effect"
import { SyncOperation, type SyncRecord, type SyncValue } from "../../../../packages/domain/src/sync.ts"
import { journalConflict } from "./journalCrypto.ts"

/** The two kinds of value an entry can hold, as the shared contract types them (immutable). */
type DreamValue = NonNullable<SyncValue["dream"]>
type RecordingValue = NonNullable<SyncValue["recording"]>

/**
 * The pure rules of the server journal: what may be written, how two changes
 * to one entry combine, and what a wipe forgets. Nothing here touches storage.
 */

/** The most conflict proposals kept under one entry. */
const MAX_PROPOSALS = 16

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/**
 * Machine suggestions live only until their deadline. One that has passed is
 * left out here, so expired content cannot reappear through a later sync.
 */
export const journalCurrent = (value: SyncValue, now: number): SyncValue => {
  const { dream, recording } = value
  return {
    dream: dream !== null && dream.voice !== undefined && dream.voice.expiresAt <= now ? withoutVoice(dream) : dream,
    recording: recording !== null && recording.analysisUntil !== undefined && recording.analysisUntil <= now
      ? { ...recording, transcript: "", tone: "", toneApproved: false }
      : recording,
    wiped: value.wiped
  }
}

const withoutVoice = (dream: DreamValue): DreamValue => {
  const { voice: _expired, ...rest } = dream
  return rest
}

/** An operation the journal will consider. Anything else is a conflict. */
export const journalAccepts = (op: SyncOperation): boolean => {
  if (!Schema.is(SyncOperation)(op)) return false
  const { dream, recording, wiped } = op.value
  if (dream !== null && recording !== null) return false
  if (dream !== null && dream.id !== op.id) return false
  // Only a kept recording is ever offered, and never for an entry whose audio is gone.
  if (recording !== null && (recording.id !== op.id || recording.state !== "kept" || wiped)) return false
  if (dream === null && recording === null && !wiped) return false
  return true
}

/** One field against the version both sides started from. */
const threeWay = <A>(base: A | null, head: A, offer: A): { readonly value: A; readonly conflict: boolean } =>
  same(head, offer) || (base !== null && same(offer, base))
    ? { value: head, conflict: false }
    : base !== null && same(head, base)
      ? { value: offer, conflict: false }
      : { value: head, conflict: true }

/** Tags are relationships: each side's additions stay and each side's removals hold. */
const mergeTags = (base: ReadonlyArray<string>, head: ReadonlyArray<string>, offer: ReadonlyArray<string>): Array<string> => {
  const removed = new Set([...base.filter((tag) => !head.includes(tag)), ...base.filter((tag) => !offer.includes(tag))])
  const merged: Array<string> = []
  for (const tag of [...head, ...offer]) {
    if (!removed.has(tag) && !merged.includes(tag)) merged.push(tag)
  }
  return merged
}

const mergeDream = (
  base: DreamValue | null,
  head: DreamValue,
  offer: DreamValue
): { readonly dream: DreamValue; readonly conflict: boolean } => {
  const text = threeWay(base?.text ?? null, head.text, offer.text)
  const createdAt = threeWay(base?.createdAt ?? null, head.createdAt, offer.createdAt)
  const voice = threeWay(base?.voice ?? null, head.voice ?? null, offer.voice ?? null)
  const kept = {
    ...head,
    text: text.value,
    tags: mergeTags(base?.tags ?? [], head.tags, offer.tags),
    createdAt: createdAt.value,
    updatedAt: Math.max(head.updatedAt, offer.updatedAt),
    revision: Math.max(head.revision, offer.revision)
  }
  const dream: DreamValue = voice.value === null ? kept : { ...kept, voice: voice.value }
  return { dream, conflict: text.conflict || createdAt.conflict || voice.conflict }
}

const RECORDING_FIELDS = [
  "mime", "durationMs", "chunks", "bytes", "revision", "state", "interrupted", "notes", "transcript", "tone",
  "toneApproved", "analysisUntil"
] as const

const mergeRecording = (
  base: RecordingValue | null,
  head: RecordingValue,
  offer: RecordingValue
): { readonly recording: RecordingValue; readonly conflict: boolean } => {
  const merged: Record<string, unknown> = { ...head }
  let conflict = false
  for (const field of RECORDING_FIELDS) {
    const outcome = threeWay<unknown>(base ? base[field] ?? null : null, head[field] ?? null, offer[field] ?? null)
    if (outcome.conflict) conflict = true
    if (outcome.value === null) delete merged[field]
    else merged[field] = outcome.value
  }
  merged.tags = mergeTags(base?.tags ?? [], head.tags, offer.tags)
  return { recording: merged as unknown as RecordingValue, conflict }
}

/** The tags an earlier version carried, whichever kind of value it was. */
const tagsOf = (value: SyncValue | null): ReadonlyArray<string> => value?.dream?.tags ?? value?.recording?.tags ?? []

export interface JournalHead {
  readonly version: number
  readonly value: SyncValue
  readonly ready: boolean
  readonly conflicts: ReadonlyArray<SyncValue>
}

export interface JournalOutcome {
  readonly value: SyncValue
  readonly conflicts: ReadonlyArray<SyncValue>
  /** This change removed audio: every earlier mention of the recording must be forgotten. */
  readonly wipe: boolean
  /** No version needs writing; the entry already says exactly this. */
  readonly unchanged: boolean
}

/**
 * Decides what `op` makes of the entry as it stands. `base` is the value of
 * the version the caller started from, or null when there was none.
 */
export const journalMerge = (head: JournalHead | null, base: SyncValue | null, op: SyncOperation, now: number): JournalOutcome => {
  if (head === null) {
    if (op.base !== 0) throw journalConflict()
    const value = journalCurrent(op.value, now)
    return { value, conflicts: [], wipe: value.wiped, unchanged: false }
  }
  if (op.base > head.version) throw journalConflict()
  const current = journalCurrent(head.value, now)
  let offer = journalCurrent(op.value, now)
  let wiped = current.wiped

  // A removal or a confirmation ends the audio. Both win over whatever was
  // still in flight for the recording, whatever version it was based on.
  if (offer.dream === null && offer.recording === null) wiped = true
  if (offer.dream !== null && (offer.wiped || current.recording !== null)) wiped = true
  if (current.wiped && offer.recording !== null) offer = { dream: null, recording: null, wiped: true }
  // An entry typed without audio never gains a recording afterwards.
  if (current.dream !== null && !current.wiped && offer.recording !== null) offer = current

  if (op.resolve) {
    // A resolution speaks for the entry as it is now; an older view cannot settle it.
    if (op.base !== head.version) throw journalConflict()
    const value = withWipe(offer, wiped)
    return { value, conflicts: [], wipe: wiped && !current.wiped, unchanged: same(value, current) && head.conflicts.length === 0 }
  }

  let value: SyncValue
  let conflicts: Array<SyncValue> = [...head.conflicts]
  if (offer.dream === null && offer.recording === null) {
    // The audio fence: what was typed survives, the recording does not.
    value = { dream: current.dream, recording: null, wiped: true }
  } else if (same(offer, current)) {
    value = current
  } else if (op.base === head.version) {
    value = offer
  } else if (current.recording !== null && offer.dream !== null) {
    // Confirmation over a recording another device had annotated: the approved words
    // stand, the tags combine, and nothing of the recording survives.
    const tags = mergeTags(tagsOf(base), current.recording.tags, offer.dream.tags)
    value = { dream: { ...offer.dream, tags }, recording: null, wiped: true }
  } else if (current.dream !== null && offer.dream !== null) {
    const merged = mergeDream(base?.dream ?? null, current.dream, offer.dream)
    if (merged.conflict) conflicts = propose(conflicts, offer)
    value = { ...current, dream: merged.dream, recording: null }
  } else if (current.recording !== null && offer.recording !== null) {
    const merged = mergeRecording(base?.recording ?? null, current.recording, offer.recording)
    if (merged.conflict) conflicts = propose(conflicts, offer)
    value = { ...current, recording: merged.recording }
  } else {
    throw journalConflict()
  }
  value = withWipe(value, wiped)
  const unchanged = same(value, current) && same(conflicts, head.conflicts)
  return { value, conflicts, wipe: wiped && !current.wiped, unchanged }
}

/** Both sides changed the same thing: the incoming version waits under the entry as a proposal. */
const propose = (conflicts: ReadonlyArray<SyncValue>, offer: SyncValue): Array<SyncValue> =>
  conflicts.some((proposal) => same(proposal, offer)) ? [...conflicts] : [...conflicts, offer].slice(-MAX_PROPOSALS)

/** Once audio is gone it stays gone: later edits keep the fence and lose the recording. */
const withWipe = (value: SyncValue, wiped: boolean): SyncValue =>
  wiped ? { dream: value.dream, recording: null, wiped: true } : { ...value, wiped: false }

/** Forgets a recording that was wiped: history and receipts keep only the irreversible fence. */
export const journalPurged = (value: SyncValue): SyncValue =>
  value.recording === null ? value : { dream: null, recording: null, wiped: true }

export const journalPurgedConflicts = (conflicts: ReadonlyArray<SyncValue>): ReadonlyArray<SyncValue> =>
  conflicts.filter((proposal) => proposal.recording === null)

/** The record a client sees: one value, its revision and any proposals waiting for a decision. */
export const journalRecordOf = (id: string, version: number, ready: boolean, conflicts: ReadonlyArray<SyncValue>, value: SyncValue): SyncRecord => ({
  dream: value.dream,
  recording: value.recording,
  wiped: value.wiped,
  id,
  version,
  ready,
  conflicts: [...conflicts]
})
