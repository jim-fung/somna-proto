import { Effect } from "effect"
import { reviewClock } from "../../../../packages/database/browser/voice.ts"
import type { VoiceItem } from "../../../../packages/domain/src/voice.ts"
import type { ReviewModel } from "./Review.ts"

/** Wait on the same clock that guards approval, including for results never
 * written to storage. Bound the wait to notice clock changes while offline.
 * A stalled or unavailable worker cannot certify a suggestion as current. */
export const waitForDeadline = (ownerId: string, until: number) => Effect.gen(function* () {
  while (true) {
    const clock = yield* Effect.tryPromise(() => reviewClock(ownerId)).pipe(
      Effect.timeout("3 seconds"), Effect.catch(() => Effect.succeed({ uncertain: true, now: 0 })))
    if (clock.uncertain || clock.now >= until) return { until, uncertain: clock.uncertain }
    yield* Effect.sleep(Math.min(until - clock.now, 10_000))
  }
})

/** Whether a recording holds anything a processor produced, with an approval of it. */
export const generated = (item: VoiceItem | null): boolean =>
  !!item && (item.transcript !== "" || item.tone !== "" || item.toneApproved)

/** Whether the editor shows, or is waiting for, anything temporary. */
export const temporary = (model: ReviewModel): boolean => {
  const item = model.item
  return !!item && (generated(item) || model.suggestions.length > 0 || model.requests.length > 0 || model.edited || model.editingTone)
}

/** The stored recording as last read, so a later read is compared with it and never with the editor. */
export const read = (item: VoiceItem | null): ReviewModel["stored"] => item
  ? { revision: item.revision, notes: item.notes, tags: item.tags, generated: generated(item) }
  : { revision: 0, notes: "", tags: [], generated: false }

export type Lapse = "deadline" | "clock"

/** Why the temporary content of this editor has to go, or null while it may stay. */
export const lapse = (model: ReviewModel, stored: VoiceItem, now: number, uncertain: boolean): Lapse | null => {
  if (!temporary(model)) return null
  // A clock that changed can't place the deadline. Hide first; a reconnect checks it.
  if (uncertain) return "clock"
  const until = Math.min(stored.analysisUntil ?? Infinity, model.item?.analysisUntil ?? Infinity)
  return until <= now || (model.stored.generated && !generated(stored)) ? "deadline" : null
}

const sameWords = (a: { notes: string; tags: ReadonlyArray<string> }, b: { notes: string; tags: ReadonlyArray<string> }) =>
  a.notes === b.notes && a.tags.length === b.tags.length && a.tags.every((tag, i) => tag === b.tags[i])

/**
 * Temporary results leave, with everything built on them: the approval, the
 * comparisons and the request still running. The person's notes and tags stay
 * exactly as typed.
 */
export const expire = (model: ReviewModel, why: Lapse, stored: VoiceItem): ReviewModel => {
  const item = model.item
  if (!item) return model
  const typed = !sameWords(item, stored)
  const moved = !sameWords(stored, model.stored)
  // Expiry alone moves the stored revision on. With nothing typed here, or nothing changed there,
  // the editor carries on from that revision instead of failing on its older one.
  const stale = typed && moved && model.authored
  const { review: _review, ...rest } = item
  return {
    ...model,
    item: {
      ...rest,
      ...(typed && model.authored ? {} : { notes: stored.notes, tags: stored.tags }),
      ...(stale ? {} : { revision: stored.revision }),
      chunks: stored.chunks,
      transcript: "", tone: "", toneApproved: false
    },
    stored: read(stored),
    requests: [], suggestions: [], edited: false, editingTone: false, permanent: false,
    // The confirmation quotes the approval, so it closes with it.
    dialog: model.dialog === "confirm" ? null : model.dialog,
    info: why === "clock"
      ? "Device time changed, so temporary suggestions are hidden. Reconnect to check expiry. Your own notes and tags are still here."
      : "Temporary suggestions expired. Your own notes and tags are still here.",
    error: stale ? "This review changed on another device. Copy your unsaved words before reopening it." : null
  }
}
