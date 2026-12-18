import { Schema } from "effect"
import { DREAM_LIMITS, mergeTags } from "../../../../packages/domain/src/dream.ts"
import { DAY_MS, defaultPolicy, type Policy, type PolicyState } from "../../../../packages/domain/src/retention.ts"
import { staleDefaults, SyncOperation, type SyncRecord, type SyncValue } from "../../../../packages/domain/src/sync.ts"
import { journalConflict } from "./journalCrypto.ts"
import {
  journalAnchor,
  journalCurrent,
  journalLifecycle,
  journalNoLife,
  journalPurgedLife,
  journalSettled,
  journalTrashEvent,
  journalWithoutVoice,
  type JournalLife
} from "./journalLife.ts"

/** The two kinds of value an entry can hold, as the shared contract types them (immutable). */
type DreamValue = NonNullable<SyncValue["dream"]>
type RecordingValue = NonNullable<SyncValue["recording"]>

/**
 * The pure rules of the server journal: what may be written, how two changes
 * to one entry combine, and what a wipe or a purge forgets. Nothing here
 * touches storage.
 */

/** The most conflict proposals kept under one entry. */
const MAX_PROPOSALS = 16

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** An operation the journal will consider. Anything else is a conflict. */
export const journalAccepts = (op: SyncOperation): boolean => {
  if (!Schema.is(SyncOperation)(op)) return false
  const { dream, recording, wiped } = op.value
  if (dream !== null && recording !== null) return false
  if (dream !== null && dream.id !== op.id) return false
  // Only a kept recording is ever offered, and never for an entry whose audio is gone.
  if (recording !== null && (recording.id !== op.id || recording.state !== "kept" || wiped)) return false
  if (dream === null && recording === null && !wiped) return false
  // The trash is for dreams; a recording is discarded, not trashed or restored.
  if (op.action !== undefined && op.action.kind !== "purge" && recording !== null) return false
  return true
}

/** Once accepted, approvals keep their original anchor and policy. */
export const journalStaleApproval = (op: SyncOperation, head: JournalHead | null, current: PolicyState): boolean => {
  const voice = op.value.dream?.voice
  if (!voice || head?.life.approvedAt != null || op.action?.kind === "purge") return false
  const days = voice.approvedAt === undefined ? undefined : (voice.expiresAt - voice.approvedAt) / DAY_MS
  const scope = voice.scope ?? "cloud"
  const origin = op.approval
  // Older queued confirmations have no provenance. Never infer consent
  // for a different rule on the basis of missing metadata.
  if (!origin) return current.revision > 0 && (days !== current.policy.aiDays || scope !== current.policy.aiScope)
  return staleDefaults(origin, current) ||
    (origin.days !== undefined && days !== origin.days) ||
    (origin.scope !== undefined && scope !== origin.scope)
}

/** One field against the version both sides started from. */
const threeWay = <A>(base: A | undefined, head: A, offer: A): { readonly value: A; readonly conflict: boolean } =>
  same(head, offer) || (base !== undefined && same(offer, base))
    ? { value: head, conflict: false }
    : base !== undefined && same(head, base)
      ? { value: offer, conflict: false }
      : { value: head, conflict: true }

const mergeDream = (
  base: DreamValue | null,
  head: DreamValue,
  offer: DreamValue
): { readonly dream: DreamValue; readonly overflow: boolean; readonly conflict: boolean } => {
  const text = threeWay(base?.text, head.text, offer.text)
  const createdAt = threeWay(base?.createdAt, head.createdAt, offer.createdAt)
  const voice = threeWay(base ? base.voice ?? null : undefined, head.voice ?? null, offer.voice ?? null)
  const tags = mergeTags(base?.tags ?? [], head.tags, offer.tags)
  const overflow = tags.length > DREAM_LIMITS.maxTags
  const kept = {
    ...head,
    text: text.value,
    tags: overflow ? head.tags : tags,
    createdAt: createdAt.value,
    updatedAt: Math.max(head.updatedAt, offer.updatedAt),
    revision: Math.max(head.revision, offer.revision)
  }
  const dream: DreamValue = voice.value === null ? journalWithoutVoice(kept) : { ...kept, voice: voice.value }
  return { dream, overflow, conflict: overflow || text.conflict || createdAt.conflict || voice.conflict }
}

const toneChoice = ({ tone, toneApproved }: RecordingValue) => ({ tone, toneApproved })

const mergeRecording = (
  base: RecordingValue | null,
  head: RecordingValue,
  offer: RecordingValue
): { readonly recording: RecordingValue; readonly conflict: boolean } => {
  const notes = threeWay(base?.notes, head.notes, offer.notes)
  const transcript = threeWay(base?.transcript, head.transcript, offer.transcript)
  // An approval belongs to the exact suggestion the person heard and reviewed.
  const tone = threeWay(base ? toneChoice(base) : undefined, toneChoice(head), toneChoice(offer))
  const tags = mergeTags(base?.tags ?? [], head.tags, offer.tags)
  const overflow = tags.length > DREAM_LIMITS.maxTags
  const until = Math.min(head.analysisUntil ?? Infinity, offer.analysisUntil ?? Infinity)
  const choice = threeWay(base ? base.review ?? null : undefined, head.review ?? null, offer.review ?? null)
  const { review: _review, ...fields } = head
  // Choices to keep personal text never carry over to a different transcript.
  const source = head.transcript === offer.transcript ? choice.value
    : transcript.value === head.transcript ? head.review : offer.review
  const recording = {
    ...fields, ...(source ? { review: source } : {}), notes: notes.value, transcript: transcript.value, ...tone.value,
    tags: overflow ? head.tags : tags, ...(Number.isFinite(until) ? { analysisUntil: until } : {})
  }
  return { recording, conflict: overflow || notes.conflict || transcript.conflict || tone.conflict || choice.conflict }
}

/** Convert only manual notes and tags. All voice fields come from the approval. */
const reconcileNotes = (
  approved: DreamValue,
  recording: RecordingValue,
  reviewed: RecordingValue | null,
  conflicts: ReadonlyArray<SyncValue>
) => {
  const localTags = recording.tags.map(tag => tag.trim().slice(0, DREAM_LIMITS.tagMaxLength)).filter(Boolean)
  const tags = mergeTags(reviewed?.tags ?? [], approved.tags, localTags)
  const overflow = tags.length > DREAM_LIMITS.maxTags
  const notes = recording.notes.trim().slice(0, DREAM_LIMITS.textMaxLength)
  const changed = notes !== "" && notes !== reviewed?.notes.trim() && notes !== approved.text.trim()
  const dream = {
    ...approved,
    text: changed && !approved.text ? notes : approved.text,
    tags: overflow ? approved.tags : tags
  }
  const value = { dream, recording: null, wiped: true }
  if (overflow || (changed && notes !== dream.text)) {
    const alternative = {
      ...dream,
      text: changed ? notes : dream.text,
      tags: overflow ? [...new Set(localTags)].slice(0, DREAM_LIMITS.maxTags) : dream.tags
    }
    conflicts = propose(conflicts, { dream: alternative, recording: null, wiped: true })
  }
  return { value, conflicts }
}

/** Recording proposals must be converted before the journal scrubs earlier versions. */
const keepManual = (conflicts: ReadonlyArray<SyncValue>, value: SyncValue, reviewed: RecordingValue | null): ReadonlyArray<SyncValue> => {
  let kept = journalPurgedConflicts(conflicts)
  if (value.dream) {
    for (const { recording } of conflicts) {
      if (!recording) continue
      const result = reconcileNotes(value.dream, recording, reviewed, kept)
      // A single alternative holds both the conflicting words and their tags.
      const notes = recording.notes.trim()
      const conflict = notes && notes !== reviewed?.notes.trim() && value.dream.text && notes !== value.dream.text.trim()
      kept = conflict || same(result.value, value) ? result.conflicts : propose(result.conflicts, result.value)
    }
  }
  return kept
}

export interface JournalHead {
  readonly version: number
  readonly value: SyncValue
  readonly ready: boolean
  readonly conflicts: ReadonlyArray<SyncValue>
  readonly life: JournalLife
}

export interface JournalOutcome {
  readonly value: SyncValue
  readonly conflicts: ReadonlyArray<SyncValue>
  readonly life: JournalLife
  /** This change removed audio: every earlier mention of the recording must be forgotten. */
  readonly wipe: boolean
  /** This change deleted the entry for good: only the terminal marker may remain. */
  readonly purge: boolean
  /** No version needs writing; the entry already says exactly this. */
  readonly unchanged: boolean
}

/** The entry as it stands, for an operation that changes nothing. */
const staying = (head: JournalHead, now: number, policy: Policy): JournalOutcome => ({
  value: journalCurrent(head.value, now, policy),
  conflicts: head.conflicts.map((proposal) => journalCurrent(proposal, now, policy)),
  life: head.life,
  wipe: false,
  purge: false,
  unchanged: true
})

/**
 * Decides what `op` makes of the entry as it stands. `base` is the value of
 * the version the caller started from, or null when there was none.
 *
 * A trash, restore or purge action names one trash event. Only that exact
 * event is restored or purged; an action that names any other state, or
 * arrives after it already succeeded, changes nothing and returns the entry as
 * it is, so a device that retries never gets stuck and never deletes twice.
 */
export const journalMerge = (
  head: JournalHead | null,
  base: SyncValue | null,
  op: SyncOperation,
  now: number,
  policy: Policy = defaultPolicy
): JournalOutcome => {
  // Retries, conflict resolutions and edits cannot move the processing
  // deadline later, even when the edited recording carries no suggestions.
  const recording = op.value.recording
  if (recording) {
    const until = Math.min(head?.value.recording?.analysisUntil ?? Infinity, recording.analysisUntil ?? Infinity)
    if (Number.isFinite(until)) {
      const analysisUntil = Math.min(until, now + 30 * DAY_MS)
      op = { ...op, value: { ...op.value, recording: { ...recording, analysisUntil } } }
    }
  }
  if (op.action === undefined) return mergePlain(head, base, op, now, policy)
  const { kind, eventId } = op.action
  // Start the recovery window at server receipt. Older clients could queue
  // a purge on clock skew, so only a confirmed choice may bypass that window.
  if (kind === "purge" && !op.action.confirmed && head) return staying(head, now, policy)
  const { action: _event, ...edit } = op
  if (op.action.unpublished && !head?.life.trash && !head?.life.purged && op.base === (head?.version ?? 0)) {
    // Both actions happened offline against one version. A newer server event
    // always takes precedence over this shortcut.
    if (kind === "restore" && op.value.dream) return mergePlain(head, base, edit, now, policy)
    if (kind === "purge") return {
      value: { dream: null, recording: null, wiped: true }, conflicts: [], life: journalPurgedLife(),
      wipe: true, purge: true, unchanged: false
    }
  }

  if (head === null) {
    // A dream trashed on its device before it was ever synced arrives with its words.
    if (kind !== "trash" || op.base !== 0 || op.value.dream === null) throw journalConflict()
    const life = journalAnchor(op.value, journalNoLife(), now)
    const value = journalCurrent(journalSettled(journalCurrent(op.value, now, policy), life, policy), now, policy)
    return { value, conflicts: [], life: { ...life, trash: journalTrashEvent(eventId, now) }, wipe: false, purge: false, unchanged: false }
  }

  const asItStands = staying(head, now, policy)
  if (head.life.purged) return asItStands
  const trashed = head.life.trash
  if (kind === "restore") {
    if (trashed === null || trashed.eventId !== eventId) return asItStands
    if (trashed.purgeAt <= now) return asItStands
    const active = { ...head, life: { ...head.life, trash: null } }
    const restored = op.value.dream ? mergePlain(active, base, edit, now, policy) : asItStands
    return { ...restored, life: { ...restored.life, trash: null }, unchanged: false }
  }
  if (kind === "purge") {
    if (trashed === null || trashed.eventId !== eventId) return asItStands
    return { value: { dream: null, recording: null, wiped: true }, conflicts: [], life: journalPurgedLife(), wipe: true, purge: true, unchanged: false }
  }
  if (currentRecording(head, now, policy) && !op.value.dream) throw journalConflict()
  // Already in the trash: the same event is a repeat, another event is stale. Neither moves the purge date.
  if (trashed !== null) return asItStands
  const { action: _action, ...plain } = op
  const offered = op.value.dream === null ? asItStands : mergePlain(head, base, plain, now, policy)
  return { ...offered, life: { ...offered.life, trash: journalTrashEvent(eventId, now) }, unchanged: false }
}

const currentRecording = (head: JournalHead, now: number, policy: Policy): boolean =>
  journalCurrent(head.value, now, policy).recording !== null

/** An ordinary write: a new entry, an edit, a discard or a confirmation. */
const mergePlain = (
  head: JournalHead | null,
  base: SyncValue | null,
  op: SyncOperation,
  now: number,
  policy: Policy
): JournalOutcome => {
  if (head === null) {
    if (op.base !== 0) throw journalConflict()
    const life = journalAnchor(op.value, journalNoLife(), now)
    const value = journalCurrent(journalSettled(journalCurrent(op.value, now, policy), life, policy), now, policy)
    return { value, conflicts: [], life, wipe: value.wiped, purge: false, unchanged: false }
  }
  if (op.base > head.version) throw journalConflict()
  const current = journalCurrent(head.value, now, policy)
  // A recording offered after its audio ended. It can never come back; its
  // manual notes and tags may still be owed to the approved dream.
  let late: RecordingValue | null = null
  if (base) base = journalCurrent(base, now, policy)
  let offer = journalCurrent(op.value, now, policy)
  let wiped = current.wiped

  // A deleted entry is gone for good: nothing that was still in flight recreates it.
  if (head.life.purged || head.life.trash) return staying(head, now, policy)
  if (head.value.recording && op.value.dream?.voice && !offer.dream?.voice) {
    // A late offline confirmation can reach us after the chosen deadline.
    // Keep only the expiry fence and scope, never the suggestions themselves.
    head = { ...head, life: journalAnchor(op.value, head.life, now) }
  }
  if (head.life.aiExpired && offer.dream?.voice) offer = { ...offer, dream: journalWithoutVoice(offer.dream) }
  if (current.recording && offer.recording) {
    const a = current.recording, b = offer.recording
    if (a.mime !== b.mime || a.bytes !== b.bytes || a.createdAt !== b.createdAt || a.durationMs !== b.durationMs) {
      throw journalConflict()
    }
  }

  // A removal or a confirmation ends the audio. Both win over whatever was
  // still in flight for the recording, whatever version it was based on.
  if (offer.dream === null && offer.recording === null) wiped = true
  if (offer.dream !== null && (offer.wiped || current.recording !== null)) wiped = true
  if (current.wiped && offer.recording !== null) {
    late = offer.recording
    offer = { dream: null, recording: null, wiped: true }
  }
  // An entry typed without audio never gains a recording afterwards.
  if (current.dream !== null && !current.wiped && offer.recording !== null) offer = current

  // An older resolution must merge like any offline edit. It cannot settle newer conflicts.
  // A late recording is no resolution of a wiped entry.
  if (op.resolve && op.base === head.version && late === null) {
    const value = withWipe(offer, wiped)
    return settled(value, [], head, now, policy, wiped && !current.wiped, same(value, current) && head.conflicts.length === 0)
  }

  let value: SyncValue
  let conflicts: ReadonlyArray<SyncValue> = head.conflicts.map((item) => journalCurrent(item, now, policy))
  if (offer.dream === null && offer.recording === null) {
    // The audio fence: what was typed survives, the recording does not.
    value = { dream: current.dream, recording: null, wiped: true }
    // A recording that arrives after the approval was never reviewed. Only a dream
    // that exists can take its notes and tags; a discard, a trash or a purge revives nothing.
    if (late !== null && current.dream !== null) {
      ;({ value, conflicts } = reconcileNotes(current.dream, late, base?.recording ?? null, conflicts))
    }
  } else if (same(offer, current)) {
    value = current
  } else if (op.base === head.version || (current.wiped && !current.dream && offer.dream)) {
    // An offline confirmation can race a discard. Keep the intentional entry, never the audio.
    value = offer
  } else if (current.recording !== null && offer.dream !== null) {
    ;({ value, conflicts } = reconcileNotes(offer.dream, current.recording, base?.recording ?? null, conflicts))
  } else if (current.dream !== null && offer.dream !== null) {
    const merged = mergeDream(base?.dream ?? null, current.dream, offer.dream)
    // A choice between paragraphs must not undo an independent tag edit.
    if (merged.conflict) conflicts = propose(conflicts, merged.overflow ? offer : {
      ...offer, dream: { ...offer.dream, tags: merged.dream.tags }
    })
    value = { ...current, dream: merged.dream, recording: null }
  } else if (current.recording !== null && offer.recording !== null) {
    const merged = mergeRecording(base?.recording ?? null, current.recording, offer.recording)
    if (merged.conflict) conflicts = propose(conflicts, offer)
    value = { ...current, recording: merged.recording }
  } else {
    throw journalConflict()
  }
  // Rebase earlier alternatives on the independent tag delta from a
  // later edit. Leave the immutable historical versions and overflow alone.
  if (current.dream && value.dream && !same(current.dream.tags, value.dream.tags)) {
    const before = current.dream.tags
    const after = value.dream.tags
    conflicts = conflicts.map(choice => {
      if (!choice.dream) return choice
      const tags = mergeTags(before, after, choice.dream.tags)
      return tags.length > DREAM_LIMITS.maxTags ? choice : { ...choice, dream: { ...choice.dream, tags } }
    })
  }
  value = withWipe(value, wiped)
  if (wiped) conflicts = keepManual(conflicts, value, base?.recording ?? null)
  return settled(value, conflicts, head, now, policy, wiped && !current.wiped, false)
}

/**
 * Gives the merged value its lifecycle: a first approval is anchored, approved
 * text carries the dates of its anchor, and text that already ended stays gone.
 * `unchanged` is decided here, once everything the entry says is known.
 */
const settled = (
  merged: SyncValue,
  conflicts: ReadonlyArray<SyncValue>,
  head: JournalHead,
  now: number,
  policy: Policy,
  wipe: boolean,
  unchanged: boolean
): JournalOutcome => {
  let life = journalAnchor(merged, head.life, now)
  if (wipe) life = { ...life, publishedAt: null, audioExpired: false }
  let value = journalSettled(merged, life, policy)
  if (life.aiExpired && value.dream?.voice !== undefined) value = { ...value, dream: journalWithoutVoice(value.dream) }
  value = journalCurrent(value, now, policy)
  const current = journalCurrent(head.value, now, policy)
  return {
    value,
    conflicts,
    life,
    wipe,
    purge: false,
    unchanged: unchanged || (same(value, current) && same(conflicts, head.conflicts) && same(life, head.life))
  }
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

/** The record a client sees: one value, its revision, any proposals waiting for a decision, and its lifecycle. */
export const journalRecordOf = (
  id: string,
  version: number,
  ready: boolean,
  conflicts: ReadonlyArray<SyncValue>,
  value: SyncValue,
  life?: JournalLife,
  policy: Policy = defaultPolicy
): SyncRecord => {
  const shown = journalLifecycle(life ?? journalNoLife(), policy)
  return {
    dream: value.dream,
    recording: value.recording,
    wiped: value.wiped,
    id,
    version,
    ready,
    conflicts: [...conflicts],
    ...(shown === undefined ? {} : { life: shown })
  }
}
