import { DAY_MS, TRASH_MS, defaultPolicy, type Lifecycle, type Policy, type TrashEvent } from "../../../../packages/domain/src/retention.ts"
import type { SyncValue } from "../../../../packages/domain/src/sync.ts"

/**
 * Retention as the journal keeps it: the lifecycle of one entry besides its
 * content, and the rules that decide when machine text and audio end. Pure
 * functions; nothing here touches storage.
 */

type DreamValue = NonNullable<SyncValue["dream"]>
type RecordingValue = NonNullable<SyncValue["recording"]>
type VoiceValue = NonNullable<DreamValue["voice"]>

/** Remembered with every version. Anchors never move once set. */
export interface JournalLife {
  /** Set while the entry sits in the trash. */
  readonly trash: TrashEvent | null
  /** Terminal: the content is gone for good and nothing may recreate the id. */
  readonly purged: boolean
  /** First publication of the audio; cloud audio days count from here. */
  readonly publishedAt: number | null
  readonly audioExpired: boolean
  /** First approval of machine text on the dream; its days count from here. */
  readonly approvedAt: number | null
  readonly approvedUntil?: number
  /** The entry's own choice of where the approved text expires, when it made one. */
  readonly scope: "cloud" | "all" | null
  readonly aiExpired: boolean
}

export const journalNoLife = (): JournalLife => ({
  trash: null,
  purged: false,
  publishedAt: null,
  audioExpired: false,
  approvedAt: null,
  scope: null,
  aiExpired: false
})

export const journalWithoutVoice = (dream: DreamValue): DreamValue => {
  const { voice: _ended, ...rest } = dream
  return rest
}

/** When approved machine text ends: its first approval plus the policy's duration. */
const isCurrent = (voice: VoiceValue): boolean => voice.approvedAt !== undefined && voice.scope !== undefined

/**
 * The value as it may be shown now. Approved text carries the dates the
 * current policy gives it, and anything past its deadline is left out: expired
 * content never reappears through a later read or sync. Temporary results on a
 * recording end at `analysisUntil`, approved or not.
 */
export const journalCurrent = (value: SyncValue, now: number, policy: Policy = defaultPolicy): SyncValue => {
  const { dream, recording } = value
  return {
    dream: dream === null
      ? null
      : dream.voice !== undefined && dream.voice.expiresAt <= now
        ? journalWithoutVoice(dream)
        : dream.voice !== undefined && !isCurrent(dream.voice)
          ? {
              ...dream,
              voice: {
                ...dream.voice,
                approvedAt: dream.voice.approvedAt ?? Math.max(0, dream.voice.expiresAt - 30 * DAY_MS),
                scope: dream.voice.scope ?? policy.aiScope
              }
            }
          : dream,
    recording: recording !== null && recording.analysisUntil !== undefined && recording.analysisUntil <= now
      ? { ...recording, transcript: "", tone: "", toneApproved: false }
      : recording,
    wiped: value.wiped
  }
}

/** First approval fixes the lifetime of a dream's machine text; no later edit moves it. */
export const journalAnchor = (value: SyncValue, life: JournalLife, now: number): JournalLife => {
  const voice = value.dream?.voice
  if (voice === undefined || life.approvedAt !== null) return life
  const approvedAt = Math.min(now, voice.approvedAt ?? voice.expiresAt - 30 * DAY_MS)
  return { ...life, approvedAt, approvedUntil: Math.min(voice.expiresAt, approvedAt + 90 * DAY_MS), scope: voice.scope ?? null }
}

/** The approved text with the dates its anchor and the policy give it. */
export const journalSettled = (value: SyncValue, life: JournalLife, policy: Policy): SyncValue => {
  const voice = value.dream?.voice
  if (value.dream === null || voice === undefined || life.approvedAt === null) return value
  return {
    ...value,
    dream: {
      ...value.dream,
      voice: { ...voice, approvedAt: life.approvedAt, expiresAt: life.approvedUntil ?? voice.expiresAt, scope: life.scope ?? policy.aiScope }
    }
  }
}

/** When cloud audio ends under the policy; null while audio is kept until confirm or discard. */
export const journalAudioDeadline = (life: JournalLife, policy: Policy): number | null =>
  life.publishedAt === null || policy.audioDays === 0 ? null : life.publishedAt + policy.audioDays * DAY_MS

/** The trash event an action opens. Its purge date never moves afterwards. */
export const journalTrashEvent = (eventId: string, at: number): TrashEvent => ({ eventId, deletedAt: at, purgeAt: at + TRASH_MS })

/** Whether an offered recording may still be published: audio that expired is gone for good. */
export const journalAudioEnded = (life: JournalLife, policy: Policy, now: number): boolean => {
  const deadline = journalAudioDeadline(life, policy)
  return life.audioExpired || life.purged || (deadline !== null && deadline <= now)
}

/** The entry's state for devices. Left out entirely while there is nothing to say. */
export const journalLifecycle = (life: JournalLife, policy: Policy): Lifecycle | undefined => {
  const life_: Record<string, unknown> = {}
  if (life.trash !== null) life_.trash = life.trash
  if (life.purged) life_.purged = true
  if (life.audioExpired) life_.audioExpired = true
  const audio = journalAudioDeadline(life, policy)
  if (audio !== null && !life.audioExpired) life_.audioExpiresAt = audio
  if (life.aiExpired) life_.aiExpired = true
  if (life.approvedAt !== null) life_.aiScope = life.scope ?? policy.aiScope
  return Object.keys(life_).length === 0 ? undefined : (life_ as Lifecycle)
}

/** The least life a purged entry keeps: only the fact that it is gone. */
export const journalPurgedLife = (): JournalLife => ({ ...journalNoLife(), purged: true })

/** True when a recording still holds temporary results whose time is up. */
export const journalTemporaryLeft = (recording: RecordingValue, now: number): boolean =>
  recording.analysisUntil !== undefined && recording.analysisUntil <= now &&
  (recording.transcript !== "" || recording.tone !== "" || recording.toneApproved)

/**
 * A stored value with everything that has ended taken out: the entry's approved
 * text once it expired for good, and temporary results past their time. Used
 * on older versions and receipts so ended content cannot come back through them.
 */
export const journalWithoutEnded = (value: SyncValue, aiEnded: boolean, now: number, policy: Policy): SyncValue => {
  const current = journalCurrent(value, now, policy)
  if (!aiEnded || current.dream === null || current.dream.voice === undefined) return current
  return { ...current, dream: journalWithoutVoice(current.dream) }
}

export type { RecordingValue }
