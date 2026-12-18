import { Labels } from "../tags/Labels.ts"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Check, ChevronRight, Moon, Pencil, Plus, Tag as TagIcon, Mic } from "lucide"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Query, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Button, Icon, Landscape, Reflection, Notice, Sheet, Spinner, TextArea, Theme } from "../../../../packages/ui/src/index.ts"
import {
  DREAM_LIMITS,
  formatStamp,
  normalizeTags,
  textOfKeep,
  JournalTag,
  type Dream
} from "../domain/Dream.ts"
import { Keeps, KeepMessage, PendingKeep, Receipt } from "../journal/Keeps.ts"
import { ProbeJournal } from "../journal/Queries.ts"
import { TagPicker } from "../journal/TagPicker.ts"
import { Questions } from "../trainer/Questions.ts"
import { journal as device } from "../../../../packages/database/browser/index.ts"
import { syncStates } from "../sync/Shared.ts"
import { AppRoute } from "../routes.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"

const Identity = { startedAt: Schema.Number, id: Schema.String, operationId: Schema.String }
const Phase = UiSchema.TaggedEnum({
  Home: {},
  Resting: {},
  /** `startedAt` is the dream's own time, kept whatever happens to the save. */
  Composing: Identity
})

export const CapturePageMessage = UiSchema.TaggedEnum({
  RequestedComposer: { focus: Schema.Boolean },
  StartedComposer: { ...Identity, focus: Schema.Boolean, reopen: Schema.NullOr(Schema.String) },
  UpdatedText: { text: Schema.String },
  ToggledTags: { value: Schema.Array(Schema.String) },
  RequestedKeep: {},
  Confirmed: { receipt: Receipt },
  Reopen: { operationId: Schema.String },
  ClickedDiscard: {},
  AttemptedLeave: { attempt: Router.Attempt },
  ConfirmedDiscard: {},
  CancelledDiscard: {},
  ClickedNewDream: {},
  ClickedReturnToSleep: {}
})

const Text = Html.ref("CaptureText", "textarea")
const silent = () => Component.noop

class BeginCapture extends Command.Service<BeginCapture>()("somna/capture/Begin", {
  args: { focus: Schema.Boolean, reopen: Schema.NullOr(Schema.String) },
  success: CapturePageMessage
}) {
  // The dream's time is read from the clock when the attempt begins.
  static readonly layer = this.toLayer(Effect.succeed(({ focus, reopen }) =>
    Effect.map(DateTime.now, now => CapturePageMessage.StartedComposer({
      startedAt: DateTime.toEpochMillis(now), id: crypto.randomUUID(), operationId: crypto.randomUUID(), focus, reopen
    }))
  ))
}

// Reuse the read-only local inventory so wake capture never opens audio, notes or transcripts.
class DraftCount extends Query.Service<DraftCount>()("somna/capture/DraftCount", {
  args: { ownerId: Schema.String }, success: Schema.NullOr(Schema.Number), staleTime: 0, idleTimeToLive: 0,
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(({ ownerId }) => Effect.tryPromise(() => device.clearPreview(ownerId)).pipe(
    Effect.match({ onSuccess: inventory => inventory.drafts, onFailure: () => null })
  ))
}

const ReceiptState = Schema.Literals(["checking", "waiting", "current", "conflict", "auth"])

const SavedSync = Html.component({
  name: "SavedDreamSync", props: Schema.Struct({ ownerId: Schema.String, id: Schema.String }),
  model: ReceiptState, message: ReceiptState, restore: false
}).make({
  init: () => "checking",
  update: (_, state) => state,
  subscriptions: ({ props }) => [syncStates(props.ownerId, state =>
    state.conflicts.some(op => op.id === props.id) ? "conflict"
      : state.pendingIds === undefined ? "checking"
      : !state.pendingIds.includes(props.id) ? "current"
      : state.phase === "auth" ? "auth" : "waiting")],
  view: (h, state) => h.p.class("saved-meta").attr("role", "status").children(
    state === "checking" ? "Checking this dream’s sync status…"
    : state === "current" ? "No changes waiting for this dream."
    : state === "conflict" ? h.a.attr("href", AppRoute.Settings.href()).children("Review conflicting versions in Settings")
    : state === "auth" ? h.a.attr("href", AppRoute.SignIn.href()).children("Sign in to sync this dream")
    : "This dream is waiting to sync.")
})

const hasContent = (text: string, tags: ReadonlyArray<string>): boolean => text.trim() !== "" || tags.length > 0
const canKeep = (text: string, tags: ReadonlyArray<string>): boolean =>
  hasContent(text, tags) && text.length <= DREAM_LIMITS.textMaxLength && tags.length <= DREAM_LIMITS.maxTags

const home = { phase: Phase.Home(), text: "", tags: [], submitted: false, confirmed: null, discardOpen: false, leaving: null }

const CapturePageModel = Schema.Struct({
  phase: Phase,
  text: Schema.String,
  tags: Schema.Array(Schema.String),
  submitted: Schema.Boolean,
  confirmed: Schema.NullOr(Receipt),
  discardOpen: Schema.Boolean,
  leaving: Schema.NullOr(Router.Attempt)
})

/**
 * Quiet capture: a word or a tag in the dark. The microphone stays off; the
 * composer keeps its words through every outcome of a save.
 */
export const CapturePage = Html.component({
  name: "CapturePage",
  props: Schema.Struct({ ownerId: Schema.String, theme: Theme, saved: Schema.NullOr(Receipt) }),
  model: CapturePageModel,
  message: CapturePageMessage,
  reads: { preferences: PreferencesProvider, keeps: Keeps },
  // A reload starts at home; a half-written dream is never restored as if kept.
  restore: false,
  queries: {
    ready: { query: ProbeJournal, args: ({ props }) => ({ ownerId: props.ownerId }) },
    drafts: { query: DraftCount, args: ({ props, model }) =>
      model.phase._tag === "Home" ? { ownerId: props.ownerId } : undefined }
  }
}).make({
  init: () => home,
  onPropsChange: (props, previous) => props.saved && props.saved.operationId !== previous.saved?.operationId
    ? CapturePageMessage.Confirmed({ receipt: props.saved }) : undefined,
  update: {
    RequestedComposer: ($, { focus }) => ($.model.phase._tag === "Home" ? $.run(BeginCapture.make({ focus, reopen: null })) : $.model),
    StartedComposer: ($, { startedAt, id, operationId, focus, reopen }) => {
      // Retry reuses the original intent. Choosing to edit creates a new
      // intent while preserving the original time and the rejected words.
      if (reopen !== null) {
        const row = $.reads.keeps.pending.find(p => p.input.operationId === reopen)
        if (!row || (row.state._tag !== "Rejected" && row.state._tag !== "Missing")) return $.model
        const phase = Phase.Composing({ startedAt: row.input.createdAt, id, operationId })
        return $.set({ ...home, phase, text: row.input.text, tags: row.input.tags })
          .send(Keeps, KeepMessage.Edit({ operationId: reopen }))
          .run(HtmlCommand.focus(Text, silent))
      }
      const next = $.set({ ...home, phase: Phase.Composing({ startedAt, id, operationId }) })
      // "Type" opens with the keyboard: focus the words once the composer is drawn.
      return focus ? next.run(HtmlCommand.focus(Text, silent)) : next
    },
    UpdatedText: ($, { text }) => $.evolve({ text }),
    ToggledTags: ($, { value }) => $.evolve({ tags: value }),
    RequestedKeep: ($) => {
      const phase = $.model.phase
      if (phase._tag !== "Composing" || $.model.submitted || !canKeep($.model.text, $.model.tags)) return $.model
      const tags = normalizeTags($.model.tags)
      const text = textOfKeep($.model.text, tags)
      const input = { id: phase.id, operationId: phase.operationId, createdAt: phase.startedAt, baseRevision: 0, text, tags }
      return $.evolve({ submitted: true, text, tags }).send(Keeps, KeepMessage.Submit({ ownerId: $.props.ownerId, input }))
    },
    Confirmed: ($, { receipt }) => $.model.submitted && $.model.phase._tag === "Composing" &&
      $.model.phase.operationId === receipt.operationId ? $.evolve({ confirmed: receipt }) : $.model,
    Reopen: ($, { operationId }) => $.run(BeginCapture.make({ focus: true, reopen: operationId })),
    ClickedDiscard: ($) =>
      hasContent($.model.text, $.model.tags) ? $.evolve({ discardOpen: true }) : $.set(home),
    AttemptedLeave: ($, { attempt }) => $.evolve({ discardOpen: true, leaving: attempt }),
    ConfirmedDiscard: ($) => $.model.leaving === null ? home :
      $.set(home).run(Router.Retry.make({ attempt: $.model.leaving }).pipe(Command.asNoop)),
    CancelledDiscard: ($) => $.evolve({ discardOpen: false, leaving: null }),
    ClickedNewDream: () => home,
    ClickedReturnToSleep: ($) => ({ ...home, phase: Phase.Resting() })
  },
  subscriptions: ({ model }) => [
    model.phase._tag === "Composing" && hasContent(model.text, model.tags) &&
      !model.submitted &&
      Router.blocked("capture", (attempt) => CapturePageMessage.AttemptedLeave({ attempt }))
  ],
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Capture")],
  view: (h, model) => {
    const { phase, confirmed } = model
    const composing = phase._tag === "Composing"
    const saved: Dream | null = confirmed && composing ? {
      id: confirmed.id, createdAt: phase.startedAt, updatedAt: confirmed.updatedAt, revision: 1,
      text: model.text, tags: model.tags
    } : null
    const pending = h.reads.keeps.pending.filter(row => !composing || row.input.operationId === phase.operationId)
      .map(row => PendingKeep(h, {
        key: row.input.operationId, props: { row, inLogbook: false },
        onEmit: { Edit: ({ input }) => CapturePageMessage.Reopen({ operationId: input.operationId }) }
      }))
    const title = saved ? "Saved on this device" : model.submitted ? "Keeping your dream" :
      composing ? "Keep a word or a tag" : "What do you remember?"
    const sub = saved ? formatStamp(saved.createdAt) :
      composing ? "Kept dreams sync when connected." : "A few words or a tag are enough."

    const homeView = () =>
      h.div.class("capture-home").children(
        pending,
        h.div.class("record").children(
          h.a.class("record-link").attr("href", AppRoute.Record.href()).attr("aria-label", "Record voice").children(
            h.span.class("record-btn").children(Icon(h, Mic)),
            h.span.class("record-copy").children(
              h.span.class("record-label").children("Record voice"),
              h.span.class("record-note").children("Record offline · Review when you're ready")
            )
          )
        ),
        h.div.class("capture-actions").children(
          Button(h, { variant: "tonal", size: "lg", class: "mn-capture-action", onPress: CapturePageMessage.RequestedComposer({ focus: true }) }).children(Icon(h, Pencil), "Type"),
          Button(h, { variant: "tonal", size: "lg", class: "mn-capture-action", onPress: CapturePageMessage.RequestedComposer({ focus: false }) }).children(Icon(h, TagIcon), "Tags")
        ),
        AsyncResult.isSuccess(h.queries.drafts) && h.queries.drafts.value !== 0 &&
          h.a.class("quiet-link").attr("href", AppRoute.ReviewQueue.href()).children(
            Icon(h, ChevronRight), h.queries.drafts.value === null ? "Check voice drafts"
              : h.queries.drafts.value === 1 ? "Review 1 local voice draft" : `Review ${h.queries.drafts.value} local voice drafts`
          ),
        h.a.class("quiet-link").attr("href", AppRoute.Logbook.href()).children(Icon(h, ChevronRight), "Open Logbook")
      )

    const savedView = (dream: Dream) => {
      const words = dream.text.split("\n")
      return h.div.class("saved").children(
        h.div.class("saved-mark").children(Reflection(h)),
        h.div.class("saved-text").children(words.map((line) => h.p.children(line))),
        dream.tags.length > 0 && Labels(h, { key: "tag-labels", props: { ownerId: h.props.ownerId, tags: dream.tags } }),
        h.span.class("saved-meta").children(formatStamp(dream.createdAt)),
        SavedSync(h, { key: "sync:" + dream.id, props: { ownerId: h.props.ownerId, id: dream.id } }),
        Questions(h, { key: "questions:" + dream.id, props: { ownerId: h.props.ownerId, dream } }),
        h.div.class("saved-actions").children(
          Button(h, { variant: "tonal", onPress: CapturePageMessage.ClickedNewDream() }).children(Icon(h, Plus), "New dream"),
          Button(h, { variant: "quiet", onPress: CapturePageMessage.ClickedReturnToSleep() }).children(Icon(h, Moon), "Return to sleep")
        )
      )
    }

    const composerView = () => {
      const ready = AsyncResult.match(h.queries.ready, {
        onInitial: () => "checking" as const,
        onFailure: () => "unavailable" as const,
        onSuccess: ({ value }) => (value ? ("ready" as const) : ("unavailable" as const))
      })
      const tooLong = model.text.length > DREAM_LIMITS.textMaxLength
      const keepable = ready === "ready" && canKeep(model.text, model.tags)
      return h.form.class("composer").on("submit", CapturePageMessage.RequestedKeep()).children(
        TextArea(h, {
          key: "dream",
          label: "What do you remember?",
          value: model.text,
          error: tooLong ? `Keep it under ${DREAM_LIMITS.textMaxLength.toLocaleString("en-GB")} characters.` : null,
          placeholder: "A word, a phrase, a fragment…",
          rows: 5,
          textareaRef: Text,
          onUpdate: (text) => CapturePageMessage.UpdatedText({ text })
        }),
        TagPicker(h, {
          key: "tags",
          props: { ownerId: h.props.ownerId, selected: model.tags, pins: h.reads.preferences.prefs.pins, label: "Tags" },
          onEmit: { Stop: () => undefined, Toggled: ({ value }) => CapturePageMessage.ToggledTags({ value }) }
        }),
        model.tags.length > DREAM_LIMITS.maxTags && h.p.class("mn-error").attr("role", "alert").children(
          `Choose up to ${DREAM_LIMITS.maxTags} tags for one entry.`
        ),
        ready === "checking" && h.p.class("status-row").children(Spinner(h), "Checking this phone…"),
        ready === "unavailable" && Notice(h, { tone: "error", children: ["On-device storage isn't answering. Your words stay here until it does."] }),
        h.div.class("composer-actions").children(
          Button(h, { variant: "ghost", onPress: CapturePageMessage.ClickedDiscard() }).children("Cancel"),
          Button(h, {
            type: "submit",
            variant: "primary",
            size: "lg",
            disabled: !keepable,
            focusableWhenDisabled: true
          }).children(Icon(h, Check), "Keep dream")
        )
      )
    }

    if (model.phase._tag === "Resting") {
      return h.div.class("page page-capture").children(
        h.div.class("rest").children(
          h.span.class("rest-mark").children(Reflection(h)),
          h.h1.class("rest-title").children("Rest well."),
          h.p.class("rest-note").children("Somna stays quiet until you come back."),
          Button(h, { variant: "quiet", onPress: CapturePageMessage.ClickedNewDream() }).children("New dream")
        )
      )
    }

    return h.div.class("page page-capture").children(
      h.section.class("hero").children(
        Landscape(h, h.props.theme),
        h.div.class("hero-body").children(
          h.h1.class("hero-title").children(title),
          h.p.class("hero-sub").children(sub)
        )
      ),
      h.div.class("page-body").children(
        saved ? savedView(saved)
        : model.submitted ? pending
        : composing ? composerView()
        : homeView(),
        Sheet(h, {
          open: model.discardOpen,
          title: "Leave this dream?",
          description: "The words and tags you started won't be kept.",
          onRequestClose: () => CapturePageMessage.CancelledDiscard(),
          children: [
            h.div.class("composer-actions").children(
              Button(h, { variant: "tonal", class: "mn-wide", onPress: CapturePageMessage.CancelledDiscard() }).children("Keep writing"),
              Button(h, { variant: "danger", class: "mn-wide", onPress: CapturePageMessage.ConfirmedDiscard() }).children("Discard")
            )
          ]
        })
      )
    )
  }
}).pipe(
  Component.provide(
    Layer.mergeAll(BeginCapture.layer, DraftCount.layer)
  )
)
