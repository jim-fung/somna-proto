import { Effect, Schema, Stream } from "effect"
import { Command, Router, Subscription, UiSchema } from "effect/ui"
import { playableDuration } from "../../../../packages/audio/browser/capture.ts"
import { journal } from "../../../../packages/database/browser/index.ts"
import { reviewClock, reviewReceipt, voice } from "../../../../packages/database/browser/voice.ts"
import { ReviewChoices, VoiceApproval, VoiceItem, VoiceLanguage } from "../../../../packages/domain/src/voice.ts"
import { DREAM_LIMITS, Dream, JournalTag, normalizeTags } from "../domain/Dream.ts"
import { AnalysisIssue, DAY, Purpose, analyze, remember, remembered } from "./Analysis.ts"
import { cancelDeferred, cancelRequests, defer } from "./Deferred.ts"
import { liveSummary } from "../capture/LiveHistory.ts"
import { localChange } from "../sync/Runtime.ts"
import { replica } from "../../../../packages/database/browser/replica.ts"
import { defaultSettings, PolicyState, Scope } from "../../../../packages/domain/src/retention.ts"

const Action = Schema.Literals(["keep", "later", "confirm", "discard", "trash"])
const Permissions = Schema.Struct({ transcribe: Schema.Boolean, tone: Schema.Boolean })
const Dialog = Schema.Literals(["transcribe", "tone", "discard", "confirm", "leave", "trash", "words"])
const Days = Schema.Literals([7, 30, 90])
const Request = Schema.Struct({ purpose: Purpose, serial: Schema.Number, language: VoiceLanguage })
const Outcome = Schema.Literals(["discard", "confirm", "later", "queued", "trash"])
/** The person's own words, kept when the recording leaves before they are saved. */
const Held = Schema.Struct({ text: Schema.String, tags: Schema.Array(Schema.String) })

export const ReviewModel = Schema.Struct({
  item: Schema.NullOr(VoiceItem),
  loading: Schema.Boolean,
  dirty: Schema.Boolean,
  /** The person typed notes or tags, or corrected a transcript, since it was last stored. */
  authored: Schema.Boolean,
  /** Unsaved words kept after the recording was removed elsewhere. In memory only, so a lock ends them. */
  held: Schema.NullOr(Held),
  /** The dream that replaced the recording, when there is one. */
  entry: Schema.NullOr(Dream),
  /** The stored recording as last read. A later read is compared with it, never with the editor. */
  stored: Schema.Struct({ revision: Schema.Number, notes: Schema.String, tags: Schema.Array(Schema.String), generated: Schema.Boolean }),
  error: Schema.NullOr(Schema.String),
  info: Schema.NullOr(Schema.String),
  liveSummary: Schema.String,
  dialog: Schema.NullOr(Dialog),
  leaving: Schema.NullOr(Router.Attempt),
  saving: Schema.NullOr(Action),
  outcome: Schema.NullOr(Outcome),
  dreamId: Schema.NullOr(Schema.String),
  rescued: Schema.NullOr(Schema.Struct({ createdAt: Schema.Number, tags: Schema.Array(Schema.String) })),
  online: Schema.Boolean,
  language: VoiceLanguage,
  permissions: Permissions,
  requests: Schema.Array(Request),
  serial: Schema.Number,
  suggestions: Schema.Array(Schema.Struct({ purpose: Purpose, value: Schema.String })),
  edited: Schema.Boolean,
  editingTone: Schema.Boolean,
  permanent: Schema.Boolean,
  days: Days,
  scope: Scope,
  defaults: PolicyState,
  previewAt: Schema.Number,
  uncertain: Schema.NullOr(Schema.Literals(["confirm", "trash", "discard"])),
  cleanup: Schema.NullOr(Schema.Literals(["confirm", "discard", "trash"]))
})
export type ReviewModel = typeof ReviewModel.Type

export const Message = UiSchema.TaggedEnum({
  Loaded: { item: Schema.NullOr(VoiceItem), permissions: Permissions, online: Schema.Boolean, liveSummary: Schema.String,
    defaults: PolicyState },
  CleanupPending: { action: Schema.Literals(["confirm", "discard", "trash"]) },
  Reload: {},
  ApprovalChanged: {},
  CheckApproval: {},
  CheckRemote: {},
  Deadline: { until: Schema.Number, uncertain: Schema.Boolean },
  /** The sync clock can no longer place a deadline. */
  SyncClock: { uncertain: Schema.Boolean },
  /** `uncertain`: the phone's clock changed, so no deadline can be placed until it reconnects. */
  Remote: { item: Schema.NullOr(VoiceItem), entry: Schema.NullOr(Dream), now: Schema.Number, uncertain: Schema.Boolean },
  /** `recheck`: the recording may have been removed while this save was running. */
  Failed: { reason: Schema.String, uncertain: Schema.Boolean, recheck: Schema.optionalKey(Schema.Boolean) },
  Copied: { ok: Schema.Boolean },
  Copy: {},
  Append: {},
  Appended: { entry: Dream },
  ShowDrop: {},
  Dropped: {},
  Network: { online: Schema.Boolean },
  ClickedAction: { action: Action },
  Saved: { action: Action, item: Schema.NullOr(VoiceItem), dreamId: Schema.NullOr(Schema.String) },
  UpdatedNotes: { text: Schema.String },
  UpdatedTags: { tags: Schema.Array(Schema.String) },
  UpdatedTranscript: { text: Schema.String },
  UpdatedTone: { text: Schema.String },
  RemovedTranscript: {},
  DismissedTone: {},
  ApprovedTone: {},
  TogglePermanent: {},
  UpdatedDays: { days: Days },
  UpdatedScope: { scope: Scope },
  UpdatedLanguage: { language: VoiceLanguage },
  Ask: { purpose: Purpose },
  Allow: { purpose: Purpose, persist: Schema.Boolean },
  Forget: { purpose: Purpose },
  Preferences: { permissions: Permissions },
  Prepared: { item: VoiceItem, purpose: Purpose, permissions: Permissions },
  Result: { serial: Schema.Number, purpose: Purpose, value: Schema.String },
  NoResult: { serial: Schema.Number, reason: Schema.String },
  CancelRequest: { purpose: Purpose },
  QueueRequest: { purpose: Purpose },
  Queued: {},
  UseSuggestion: { purpose: Purpose },
  DismissSuggestion: { purpose: Purpose },
  CloseDialog: {},
  Preview: { at: Schema.Number, defaults: PolicyState },
  ShowDiscard: {},
  ShowTrash: {},
  TryLeave: { attempt: Router.Attempt },
  Leave: {}
})
export type Message = typeof Message.Type

export const initial: ReviewModel = {
  item: null, loading: true, dirty: false, error: null, info: null, dialog: null, leaving: null,
  saving: null, outcome: null, dreamId: null, rescued: null, online: false, language: "auto",
  authored: false, held: null, entry: null, stored: { revision: 0, notes: "", tags: [], generated: false },
  permissions: { transcribe: false, tone: false }, requests: [], serial: 0, suggestions: [],
  liveSummary: "", edited: false, editingTone: false, permanent: false, days: 30, scope: "cloud", defaults: defaultSettings, previewAt: 0, uncertain: null, cleanup: null
}

export const finalContent = (model: ReviewModel, item: VoiceItem) => {
  const personal = model.permanent && model.edited
  const text = [personal ? item.transcript.trim() : "", item.notes.trim()].filter(Boolean).join("\n\n")
  const transcript = personal || item.state === "draft" ? "" : item.transcript.trim()
  const tone = item.state === "kept" && item.toneApproved ? item.tone.trim() : ""
  const tags = normalizeTags(item.tags)
  const approval: VoiceApproval | undefined = transcript || tone ? { transcript, tone, days: model.days, scope: model.scope, policyRevision: model.defaults.revision } : undefined
  const valid = !!(text || tags.length || approval) && text.length <= DREAM_LIMITS.textMaxLength &&
    tags.length <= DREAM_LIMITS.maxTags && tags.every((t) => t.length <= DREAM_LIMITS.tagMaxLength)
  return { text, tags, approval, valid }
}

const permissions = (ownerId: string) => ({
  transcribe: remembered(ownerId, "transcribe"), tone: remembered(ownerId, "tone")
})

function reason(error: unknown): string {
  if (error instanceof AnalysisIssue) return error.message
  const code = error && typeof error === "object" && "code" in error ? error.code : null
  switch (code) {
    case "quota": return "This browser is out of room. Free space and try again."
    case "busy": return "Another tab is using the journal. Close it and retry."
    case "conflict": return "The recording or account settings changed. Check your choices before trying again."
    case "invalid": return "Check the length of your words and tags, then try again."
    default: return "Couldn't verify the change. Check the recording and try again."
  }
}

const failed = (error: unknown) => Message.Failed({ reason: reason(error), uncertain: false })
/** A forced close can leave an interrupted draft without a final duration.
 * Check the persisted prefix on reopening, including a missing middle chunk. */
async function loadRecording(ownerId: string, id: string) {
  const item = await voice.get(ownerId, id)
  if (!item || item.state !== "draft" || item.bytes === 0) return item
  const blob = await voice.audio(ownerId, id).catch(() => null)
  const playableMs = !blob ? 0 : item.playableMs && blob.size === item.bytes
    ? item.playableMs : await playableDuration(blob)
  return { ...item, playableMs, interrupted: item.interrupted || !playableMs || blob?.size !== item.bytes || playableMs + 250 < item.durationMs }
}

export class Load extends Command.Service<Load>()("somna/review/Load", {
  args: { ownerId: Schema.String, id: Schema.String }, success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, id }) =>
    Effect.tryPromise(async () => {
      const [item, defaults] = await Promise.all([loadRecording(ownerId, id), replica.settings(ownerId)])
      if (!item) {
        // The account could have closed after commit but before the reply.
        const receipt = await reviewReceipt(ownerId, id)
        const action = receipt.operationId?.startsWith("trash-") ? "trash" : receipt.operationId ? "confirm" : "discard"
        if (receipt.cleanup) return Message.CleanupPending({ action })
        if (receipt.operationId) return Message.Saved({ action, item: null, dreamId: action === "confirm" ? id : null })
      }
      return Message.Loaded({
        defaults, item, permissions: permissions(ownerId), online: navigator.onLine,
        liveSummary: item ? liveSummary(ownerId, item.id, item.durationMs) : ""
      })
    }).pipe(Effect.catch(failure => Effect.succeed(failed(failure.cause))))))
}

export class CheckRemote extends Command.Service<CheckRemote>()("somna/review/CheckRemote", {
  args: { ownerId: Schema.String, id: Schema.String }, success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, id }) =>
    Effect.tryPromise(async () => {
      const item = await voice.get(ownerId, id)
      // A recording removed elsewhere may have left a dream under the same id.
      return { item, entry: item ? null : (await journal.list(ownerId, [id]))[0] ?? null, ...await reviewClock(ownerId) }
    }).pipe(Effect.match({
      onSuccess: value => Message.Remote(value),
      onFailure: () => Message.SyncClock({ uncertain: true })
    }))))
}

/** Only after comparing both versions. Append to the visible revision
 * without touching the approved fields, media state or existing tags. */
export class AppendWords extends Command.Service<AppendWords>()("somna/review/AppendWords", {
  args: { owner: Schema.String, entry: Dream, held: Held }, success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ owner, entry, held }) => Effect.tryPromise(async () => {
    const text = entry.text === held.text ? entry.text : [entry.text, held.text].filter(Boolean).join("\n\n")
    const tags = normalizeTags([...entry.tags, ...held.tags])
    const saved = await journal.save(owner, {
      operationId: crypto.randomUUID(), id: entry.id, createdAt: entry.createdAt, text, tags, baseRevision: entry.revision
    })
    localChange(owner, entry.id)
    return Message.Appended({ entry: saved })
  }).pipe(Effect.catch(() => Effect.succeed(Message.Failed({
    reason: "Couldn’t add these changes. Check the latest dream or copy your words before leaving.", uncertain: false, recheck: true
  }))))))
}

/** The words reach the clipboard only because of this press. Nothing is stored elsewhere. */
export class CopyWords extends Command.Service<CopyWords>()("somna/review/Copy", {
  args: { text: Schema.String }, success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ text }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(Effect.match({
      onSuccess: () => Message.Copied({ ok: true }),
      onFailure: () => Message.Copied({ ok: false })
    }))))
}

export class OpenPreview extends Command.Service<OpenPreview>()("somna/review/Preview", {
  args: { ownerId: Schema.String }, success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) =>
    Effect.tryPromise(() => replica.settings(ownerId)).pipe(Effect.match({
      onSuccess: defaults => Message.Preview({ at: Date.now(), defaults }),
      onFailure: failure => failed(failure.cause)
    }))))
}

export class StoreReview extends Command.Service<StoreReview>()("somna/review/Store", {
  args: { ownerId: Schema.String, action: Action, item: VoiceItem, text: Schema.String, review: ReviewChoices, approval: Schema.NullOr(VoiceApproval) },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, action, item, text, review, approval }) =>
    Effect.tryPromise({
      try: async () => {
        const { id, revision, notes, tags, transcript, tone, toneApproved } = item
        if (action !== "trash") cancelDeferred(ownerId, id)
        switch (action) {
          case "discard":
            await voice.discard(ownerId, id, revision)
            if (item.state === "kept") localChange(ownerId, id)
            return Message.Saved({ action, item: null, dreamId: null })
          case "trash":
            await voice.confirm(ownerId, id, revision, "trash-" + id + "-" + revision,
              notes.trim(), normalizeTags(tags), undefined, true)
            cancelDeferred(ownerId, id)
            localChange(ownerId, id)
            return Message.Saved({ action, item: null, dreamId: null })
          case "confirm": {
            const operationId = "review-" + id + "-" + revision
            const dream = await voice.confirm(ownerId, id, revision, operationId, text, normalizeTags(tags), approval ?? undefined)
            localChange(ownerId, id)
            return Message.Saved({ action, item: null, dreamId: dream.id })
          }
          case "later":
            await voice.update(ownerId, id, { notes, tags, transcript, tone, toneApproved, review }, revision)
            localChange(ownerId, id)
            return Message.Saved({ action, item: null, dreamId: null })
          case "keep": {
            const kept = await voice.keep(ownerId, id, revision, item.playableMs)
            localChange(ownerId, id)
            return Message.Saved({ action, item: kept, dreamId: null })
          }
        }
      },
      catch: (error) => error
    }).pipe(Effect.catch((error): Effect.Effect<Message> => {
      const code = error && typeof error === "object" && "code" in error ? error.code : ""
      if (code === "cleanup_pending" && (action === "confirm" || action === "discard" || action === "trash")) {
        if (action === "trash") cancelDeferred(ownerId, item.id)
        return Effect.succeed(Message.CleanupPending({ action }))
      }
      const uncertain = (action === "confirm" || action === "trash" || action === "discard") && !(error instanceof AnalysisIssue) &&
        !["conflict", "invalid", "quota", "operation_mismatch"].includes(String(code))
      return Effect.succeed(Message.Failed({ reason: uncertain
        ? action === "trash" ? "The deletion wasn’t confirmed. Check this same request before making other changes."
          : "The save wasn't confirmed. Retry this same save to check its receipt."
        : reason(error), uncertain, ...(code === "conflict" ? { recheck: true } : {}) }))
    }))))
}

/** Pin the time limit to the first permission, even when a reply or connection is lost. */
export class QueueRequest extends Command.Service<QueueRequest>()("somna/review/Queue", {
  args: { ownerId: Schema.String, item: VoiceItem, request: Request }, success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, item, request }) => Effect.tryPromise({
    try: () => defer(ownerId, item, request.purpose, request.language), catch: error => error
  }).pipe(Effect.match({ onSuccess: () => {
    localChange(ownerId, item.id)
    return Message.Queued()
  }, onFailure: failed }))))
}

export class Permission extends Command.Service<Permission>()("somna/review/Permission", {
  args: { ownerId: Schema.String, item: VoiceItem, purpose: Purpose, choice: Schema.Literals(["once", "remember", "forget"]) },
  success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, item, purpose, choice }) =>
    Effect.tryPromise({
      try: async () => {
        if (choice !== "once") remember(ownerId, purpose, choice === "remember")
        if (choice === "forget") {
          cancelRequests(ownerId, purpose)
          return Message.Preferences({ permissions: permissions(ownerId) })
        }
        cancelDeferred(ownerId, item.id, undefined, purpose)
        if (item.state !== "kept") throw new AnalysisIssue("Keep this recording before analysis.")
        const clock = await reviewClock(ownerId)
        if (clock.uncertain || (item.analysisUntil !== undefined && clock.now >= item.analysisUntil)) {
          throw new AnalysisIssue("The analysis period ended or the device time needs to be checked.")
        }
        const prepared = item.analysisUntil ? item : await voice.update(ownerId, item.id,
          { analysisUntil: clock.now + 30 * DAY }, item.revision)
        return Message.Prepared({ purpose, item: prepared, permissions: permissions(ownerId) })
      },
      catch: (error) => error
    }).pipe(Effect.catch((error) => Effect.succeed(failed(error)))) ))
}

/** Exiting, cancelling or signing out interrupts the scoped fetch. A late reply cannot replace edits. */
export const processing = (ownerId: string, item: VoiceItem, request: typeof Request.Type) =>
  Subscription.make("voice-analysis-" + request.purpose, [ownerId, item.id, request.serial] as const, () =>
    Stream.fromEffect(Effect.tryPromise({
      try: async (signal) => {
        const value = await analyze(voice, { ownerId, item, purpose: request.purpose, language: request.language }, signal)
        const clock = await reviewClock(ownerId)
        if (clock.uncertain || !item.analysisUntil || clock.now >= item.analysisUntil) throw new AnalysisIssue("Suggestion unavailable.")
        return value
      },
      catch: (error) => error
    }).pipe(
      Effect.timeout("255 seconds"),
      Effect.match({
        onSuccess: (value) => Message.Result({ serial: request.serial, purpose: request.purpose, value }),
        onFailure: (error) => Message.NoResult({
          serial: request.serial, reason: error instanceof AnalysisIssue ? error.message :
            "Analysis didn't finish. Your recording is still saved. Try again when connected."
        })
      })
    )))
