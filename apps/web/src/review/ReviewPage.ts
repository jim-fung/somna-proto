import { Access } from "../account/Access.ts"
import { Effect, Layer, Schema, Stream } from "effect"
import { Command, Component, Head, Router, Subscription } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Theme } from "../../../../packages/ui/src/index.ts"
import type { VoiceItem } from "../../../../packages/domain/src/voice.ts"
import type { PolicyState } from "../../../../packages/domain/src/retention.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { AppendWords, CheckRemote, CopyWords, Load, Message, OpenPreview, Permission, QueueRequest, ReviewModel, finalContent, initial, processing } from "./Review.ts"
import { expire, lapse, read, temporary, waitForDeadline } from "./Deadline.ts"
import { onReplicaChange } from "../sync/Session.ts"
import { syncStates } from "../sync/Shared.ts"
import { ReviewApprovals, ReviewMessage, waiting } from "./Approvals.ts"
import { reviewView } from "./ReviewView.ts"

const choices = (item: VoiceItem | null, defaults: PolicyState) => ({
  edited: !!item?.transcript && !!item.review?.edited,
  permanent: !!item?.transcript && !!item.review?.edited && !!item.review.permanent,
  days: item?.review?.days ?? defaults.policy.aiDays,
  scope: item?.review?.scope ?? defaults.policy.aiScope
})

/** `typed`: the person wrote this themselves, rather than accepting a suggestion. */
const edit = (model: ReviewModel, changes: Partial<VoiceItem>, typed = false): ReviewModel => {
  if (!model.item || model.saving || model.uncertain || model.loading) return model
  return { ...model, item: { ...model.item, ...changes }, dirty: true, authored: model.authored || typed, error: null, info: null }
}

/** What the person wrote is kept when the recording leaves. Audio, suggestions and unconfirmed
 * corrections are not: they go with the recording. `late`: their period is over or can't be placed,
 * so a corrected transcript doesn't count as the person's words. */
const heldWords = (model: ReviewModel, late = false): ReviewModel["held"] => {
  const item = model.item
  if (!item || !model.authored) return null
  const { text, tags } = finalContent(late ? { ...model, permanent: false } : model, item)
  return text || tags.length ? { text, tags } : null
}

const applyResult = (model: ReviewModel, purpose: "tone" | "transcribe", value: string): ReviewModel => {
  const suggestions = model.suggestions.filter(s => s.purpose !== purpose)
  return purpose === "tone"
    ? { ...edit(model, { tone: value, toneApproved: false }), suggestions }
    : { ...edit(model, { transcript: value }), suggestions, permanent: false, edited: false }
}

export const ReviewPage = Html.component({
  name: "ReviewPage",
  props: Schema.Struct({ ownerId: Schema.String, id: Schema.String, theme: Theme, phase: Schema.String }),
  model: ReviewModel,
  message: Message,
  restore: false,
  reads: { preferences: PreferencesProvider, access: Access, reviews: ReviewApprovals }
}).make({
  init: ($) => $.props.phase ? initial : $.set(initial).run(Load.make({ ownerId: $.props.ownerId, id: $.props.id })),
  update: {
    ApprovalChanged: $ => {
      const { ownerId, id } = $.props
      const row = waiting($.reads.reviews, ownerId, id)
      if (!row) return $.model
      const { action } = row.reference
      if (row.phase === "saving" || row.phase === "checking") return $.evolve({ saving: action })
      if ((row.phase === "cleanup" || row.phase === "uncertain") && action !== "keep" && action !== "later") {
        return { ...initial, loading: false, cleanup: row.phase === "cleanup" ? action : null,
          uncertain: row.phase === "uncertain" ? action : null }
      }
      const release = ReviewMessage.Release({ ownerId, id })
      if (row.phase === "rejected") {
        const rescue = !$.model.item && (row.notes || row.tags.length) ? { text: row.notes, tags: row.tags } : null
        return $.evolve({ loading: false, saving: null, dialog: null, error: row.reason, held: rescue,
          dirty: !!rescue || $.model.dirty }).send(ReviewApprovals, release).run(CheckRemote.make({ ownerId, id }))
      }
      // A later visit to a deferred recording opens its newly saved contents.
      if (action === "keep" || (action === "later" && !$.model.item)) {
        return $.set(initial).send(ReviewApprovals, release).run(Load.make({ ownerId, id }))
      }
      const item = $.model.item
      return $.set({ ...initial, loading: false, outcome: action, dreamId: action === "confirm" ? id : null,
        rescued: action === "confirm" && item?.state === "draft" ? { createdAt: item.createdAt, tags: item.tags } : null
      }).send(ReviewApprovals, release)
    },
    CheckApproval: $ => {
      const { ownerId, id } = $.props
      return waiting($.reads.reviews, ownerId, id)
        ? $.send(ReviewApprovals, ReviewMessage.Recheck({ ownerId, id }))
        : $.set(initial).run(Load.make({ ownerId, id }))
    },
    Loaded: ($, { item, permissions, online, liveSummary, defaults }) =>
      ({ ...initial, item, permissions, online, liveSummary, defaults, ...choices(item, defaults), stored: read(item), loading: false }),
    Reload: ($) => $.set(initial).run(Load.make({ ownerId: $.props.ownerId, id: $.props.id })),
    CheckRemote: ($) => $.run(CheckRemote.make({ ownerId: $.props.ownerId, id: $.props.id })),
    SyncClock: ($, { uncertain }) => uncertain && temporary($.model) && $.model.item
      ? expire($.model, "clock", $.model.item) : $.model,
    Deadline: ($, { until, uncertain }) => $.model.item?.analysisUntil === until && temporary($.model)
      ? expire($.model, uncertain ? "clock" : "deadline", $.model.item) : $.model,
    Remote: ($, { item, entry, now, uncertain }) => {
      const model = $.model
      const previous = model.item
      // The words stay until the person copies or drops them. A later change only moves the dream on.
      if (model.held) return item ? model : $.evolve({ entry })
      if (!previous || model.outcome || model.cleanup) return model
      if (!item) {
        if (model.saving || model.uncertain) return model
        const held = heldWords(model, previous.analysisUntil !== undefined && (uncertain || previous.analysisUntil <= now))
        return held
          ? { ...initial, held, entry, dirty: true, online: model.online, loading: false }
          : { ...initial, entry, loading: false }
      }
      if (item.revision < previous.revision) return model
      // The stored recording and the sync clock decide. This holds while a save runs or is unconfirmed too.
      const why = lapse(model, item, now, uncertain)
      if (why) return expire(model, why, item)
      if (model.saving || model.uncertain) return model
      if (item.revision === previous.revision || model.dirty) {
        const conflict = item.revision > previous.revision
        return $.evolve({
          item: { ...previous, chunks: item.chunks }, stored: read(item),
          requests: item.chunks && !conflict ? model.requests : [],
          dialog: conflict ? null : model.dialog,
          error: conflict ? "This review changed on another device. Copy your unsaved words before reopening it." : model.error
        })
      }
      return $.evolve({ item, stored: read(item), dialog: null, requests: [], suggestions: [],
        info: "Updated from another device.", error: null, ...choices(item, model.defaults), editingTone: false })
    },
    Failed: ($, { reason, uncertain, recheck }) => {
      const next = $.evolve({
        error: reason, info: null, loading: false, dialog: null, saving: null,
        uncertain: uncertain ? ($.model.saving === "trash" ? "trash" : "confirm") : null
      })
      return recheck ? next.run(CheckRemote.make({ ownerId: $.props.ownerId, id: $.props.id })) : next
    },
    Copy: $ => $.model.held?.text ? $.run(CopyWords.make({ text: $.model.held.text })) : $.model,
    Append: $ => {
      const { held, entry, saving } = $.model
      if (!held || !entry || saving) return $.model
      return $.evolve({ saving: "later" }).run(AppendWords.make({ owner: $.props.ownerId, entry, held }))
    },
    Appended: ($, { entry }) => ({ ...initial, entry, loading: false, dreamId: entry.id, outcome: "confirm" as const }),
    Copied: ($, { ok }) => $.evolve({
      info: ok ? "Words copied. Paste them where you want to keep them." : null,
      error: ok ? null : "Couldn’t copy. Select your words and copy them yourself."
    }),
    ShowDrop: ($) => $.evolve({ dialog: "words", info: null, error: null }),
    Dropped: ($) => ({ ...initial, entry: $.model.entry, loading: false }),
    CleanupPending: ($, { action }) => $.evolve({
      cleanup: action, dirty: false, saving: null, uncertain: null, dialog: null
    }),
    Network: ($, { online }) => {
      const next = !online && $.model.online && $.model.requests.length
        ? $.evolve({ online, requests: [], info: "Connection lost. Audio may have reached the server. Tap again to retry." })
        : $.evolve({ online })
      // A connection lets the worker place the clock again.
      return online ? next.run(CheckRemote.make({ ownerId: $.props.ownerId, id: $.props.id })) : next
    },
    UpdatedNotes: ($, { text }) => edit($.model, { notes: text }, true),
    UpdatedTags: ($, { tags }) => edit($.model, { tags }, true),
    UpdatedTranscript: ($, { text }) => ({
      ...edit($.model, { transcript: text }, true), edited: true, permanent: false
    }),
    RemovedTranscript: ($) => ({
      ...edit($.model, { transcript: "" }), edited: false, permanent: false,
      requests: $.model.requests.filter(t => t.purpose !== "transcribe"),
      suggestions: $.model.suggestions.filter(t => t.purpose !== "transcribe")
    }),
    UpdatedTone: ($, { text }) => ({ ...edit($.model, { tone: text, toneApproved: false }), editingTone: true }),
    DismissedTone: ($) => ({
      ...edit($.model, { tone: "", toneApproved: false }), editingTone: false,
      requests: $.model.requests.filter(t => t.purpose !== "tone"),
      suggestions: $.model.suggestions.filter(t => t.purpose !== "tone")
    }),
    ApprovedTone: ($) => edit($.model, { toneApproved: !$.model.item?.toneApproved }),
    TogglePermanent: ($) => $.evolve({ dirty: true, permanent: $.model.edited && !$.model.permanent }),
    UpdatedDays: ($, { days }) => $.evolve({ dirty: true, days }),
    UpdatedScope: ($, { scope }) => $.evolve({ dirty: true, scope }),
    UpdatedLanguage: ($, { language }) => $.evolve({ language }),
    Ask: ($, { purpose }) => {
      const item = $.model.item
      if (!item || item.state !== "kept" || $.model.requests.some(r => r.purpose === purpose) || $.model.saving || $.model.loading) return $.model
      if (!$.model.permissions[purpose]) return $.evolve({ dialog: purpose, info: null, error: null })
      return $.evolve({ loading: true, error: null, info: null }).run(
        Permission.make({ ownerId: $.props.ownerId, item, purpose, choice: "once" }))
    },
    Allow: ($, { purpose, persist }) => {
      const item = $.model.item
      if (!item || $.model.dialog !== purpose || $.model.loading || $.model.saving) return $.model
      return $.evolve({ loading: true, dialog: null }).run(Permission.make({
        ownerId: $.props.ownerId, item, purpose, choice: persist ? "remember" : "once"
      }))
    },
    Forget: ($, { purpose }) => !$.model.item ? $.model :
      $.evolve({ requests: $.model.requests.filter(t => t.purpose !== purpose), info: null }).run(Permission.make({
        ownerId: $.props.ownerId, item: $.model.item, purpose, choice: "forget"
      })),
    Preferences: ($, { permissions }) => $.evolve({ permissions, info: "Permission removed. You'll be asked again." }),
    Prepared: ($, { item, purpose, permissions }) => {
      // The recording can leave while permission is being checked. Nothing is requested then.
      if (!$.model.item) return $.model
      const serial = $.model.serial + 1
      return $.evolve({
        item: { ...item, ...$.model.item, revision: item.revision, analysisUntil: item.analysisUntil ?? 0 },
        stored: read(item),
        permissions, loading: false, serial, suggestions: $.model.suggestions.filter(t => t.purpose !== purpose),
        requests: [...$.model.requests, { purpose, serial, language: $.model.language }]
      })
    },
    Result: ($, { serial, purpose, value }) => {
      if (!$.model.requests.some(t => t.serial === serial && t.purpose === purpose) || !$.model.item) return $.model
      const model = { ...$.model, requests: $.model.requests.filter(t => t.serial !== serial) }
      const existing = purpose === "tone" ? $.model.item.tone : $.model.item.transcript
      const editing = purpose === "tone" ? model.editingTone : model.edited
      return existing.trim() || editing || model.loading
        ? { ...model, suggestions: [...model.suggestions, { purpose, value }] }
        : applyResult(model, purpose, value)
    },
    NoResult: ($, { serial, reason }) => !$.model.requests.some(t => t.serial === serial) ? $.model :
      $.evolve({ requests: $.model.requests.filter(t => t.serial !== serial), error: reason }),
    QueueRequest: ($, { purpose }) => {
      const { requests, item, online, dirty, loading } = $.model
      const request = requests.find(t => t.purpose === purpose)
      if (online || dirty || loading || !item || !request) return $.model
      return $.evolve({ requests: requests.filter(t => t.purpose !== purpose), loading: true })
        .run(QueueRequest.make({ ownerId: $.props.ownerId, request, item }))
    },
    Queued: ($) => $.model.requests.length || $.model.dirty || $.model.suggestions.length
      ? $.evolve({ loading: false, info: "Request queued. Your other choice is unchanged." })
      : { ...initial, loading: false, outcome: "queued" as const },
    CancelRequest: ($, { purpose }) => $.evolve({
      requests: $.model.requests.filter(t => t.purpose !== purpose),
      info: "Request stopped. Any audio already sent may have reached the Somna server."
    }),
    UseSuggestion: ($, { purpose }) => {
      const suggestion = $.model.suggestions.find(s => s.purpose === purpose)
      return suggestion ? applyResult($.model, purpose, suggestion.value) : $.model
    },
    DismissSuggestion: ($, { purpose }) => $.evolve({ suggestions: $.model.suggestions.filter(s => s.purpose !== purpose) }),
    CloseDialog: ($) => $.evolve({ dialog: null, leaving: null }),
    Preview: ($, { at, defaults }) => $.evolve({ loading: false, defaults, dialog: "confirm", previewAt: at }),
    ShowTrash: ($) => $.evolve({ dialog: "trash" }),
    ShowDiscard: ($) => $.evolve({ dialog: "discard" }),
    ClickedAction: ($, { action }) => {
      const item = $.model.item
      if (!item || $.props.phase || $.model.saving || $.model.uncertain || $.model.cleanup || $.model.requests.length || $.model.loading) return $.model
      if (action === "discard" && $.model.dialog !== "discard") return $.model
      if (action === "trash" && (item.state !== "kept" || (!item.notes.trim() && !item.tags.length) ||
          $.model.dialog !== "trash")) return $.model
      const content = finalContent($.model, item)
      if (action === "confirm") {
        if (!content.valid) return $.model
        if ($.model.dialog !== "confirm") return $.evolve({ loading: true }).run(OpenPreview.make({ ownerId: $.props.ownerId }))
      }
      return $.evolve({ saving: action, dialog: null, error: null, info: null }).send(ReviewApprovals, ReviewMessage.Decide({ request: {
        ownerId: $.props.ownerId, action, item, text: content.text, approval: content.approval ?? null,
        review: { edited: $.model.edited, permanent: $.model.permanent, days: $.model.days,
          scope: $.model.scope, policyRevision: $.model.defaults.revision }
      } }))
    },
    Saved: ($, { action, item, dreamId }) => action === "keep"
      ? $.evolve({ item, stored: read(item), saving: null, dirty: false, authored: false, info: "Recording saved on this device." })
      : {
          ...initial, loading: false, outcome: action, dreamId,
          rescued: action === "confirm" && $.model.item?.state === "draft"
            ? { createdAt: $.model.item.createdAt, tags: $.model.item.tags } : null
        },
    TryLeave: ($, { attempt }) => $.evolve({ dialog: "leave", leaving: attempt }),
    Leave: ($) => $.model.leaving === null ? $.model : $.set({ ...initial, loading: false }).run(
      Router.Retry.make({ attempt: $.model.leaving }).pipe(Command.asNoop))
  },
  subscriptions: ({ props, model }) => {
    // A result that was never stored has no deadline in the worker. This timer is its own.
    const deadline = model.item?.analysisUntil
    const timer = deadline === undefined || !temporary(model) ? null : Subscription.make(
      "review-deadline", [props.ownerId, props.id, deadline] as const, () =>
        Stream.fromEffect(waitForDeadline(props.ownerId, deadline).pipe(Effect.map(Message.Deadline))))
    return [
      props.phase !== "" && Subscription.make("review-state", props.phase, () => Stream.make(Message.ApprovalChanged())),
      onReplicaChange(props.ownerId, props.id, Message.CheckRemote()),
      // The sync clock reports a changed phone clock as soon as it sees it.
      syncStates(props.ownerId, (state) => Message.SyncClock({ uncertain: state.clockUncertain === true })),
      HtmlSubscription.onConnectivity((online) => Message.Network({ online })),
      ...model.requests.map(request => model.item !== null && model.online &&
        processing(props.ownerId, model.item, request)),
      timer,
      // Time passes, or is changed, while the page is hidden or asleep.
      Subscription.make("review-resume", [props.ownerId, props.id] as const, () =>
        Stream.merge(Stream.fromEventListener(document, "visibilitychange"), Stream.fromEventListener(window, "pageshow")).pipe(
          Stream.filter(() => !document.hidden), Stream.map(() => Message.CheckRemote()))),
      model.saving !== null && model.held !== null && Router.blocked("review-commit"),
      !model.saving && (model.dirty || model.requests.length > 0) &&
        Router.blocked("review-changes", (attempt) => Message.TryLeave({ attempt }))
    ]
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Review & Wipe")],
  view: (h, model) => {
    const { status, away, visit } = h.reads.access
    const playable = !away && status._tag === "Open" && !status.rechecking && status.ownerId === h.props.ownerId
    return reviewView(h, model, h.props.ownerId, h.reads.preferences.prefs.pins, playable ? visit : null)
  }
}).pipe(Component.provide(Layer.mergeAll(AppendWords.layer, CheckRemote.layer, Load.layer, Permission.layer, OpenPreview.layer, QueueRequest.layer, CopyWords.layer)))
