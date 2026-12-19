import { privateSignal, suspendedEvent } from "../account/Privacy.ts"
import { CircleStop, Mic, Square } from "lucide"
import { Effect, Layer, Schema, Stream } from "effect"
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Notice, Sheet, Spinner, Theme } from "../../../../packages/ui/src/index.ts"
import {
  CaptureFailureReason,
  DraftSummarySchema,
  InterruptionReason,
  MAX_DURATION_MS,
  VoiceCaptureService,
  captureClock,
  captureEvents,
  formatDuration,
  type CaptureEvent,
  type CaptureFailure,
  type Interruption
} from "../../../../packages/audio/browser/index.ts"
import { normalizeTags } from "../domain/Dream.ts"
import { TagPicker } from "../journal/TagPicker.ts"
import { AppRoute } from "../routes.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { livePreview } from "./Live.ts"
import { voice } from "../../../../packages/database/browser/voice.ts"
import { localChange } from "../sync/Runtime.ts"

const Navigation = Router.navigable(AppRoute)

const Phase = UiSchema.TaggedEnum({
  Idle: {},
  /** The permission prompt is open. Nothing is recorded. */
  Requesting: {},
  Recording: { id: Schema.String, mime: Schema.String, startedAt: Schema.Number },
  /** Stop was asked for; the last chunks are being written. */
  Stopping: { id: Schema.String }
})

const StopReason = Schema.Union([InterruptionReason, Schema.Literal("user")])
type StopReason = typeof StopReason.Type

export const RecordPageMessage = UiSchema.TaggedEnum({
  RequestedStart: { live: Schema.Boolean },
  Hold: { pointerId: Schema.Number, y: Schema.Number },
  Slide: { pointerId: Schema.Number, y: Schema.Number },
  Release: { pointerId: Schema.Number, y: Schema.Number, cancelled: Schema.Boolean },
  LiveConsent: { open: Schema.Boolean },
  ResumePreview: {},
  LivePreview: { id: Schema.String, interval: Schema.Int, words: Schema.NullOr(Schema.String) },
  StopPreview: {},
  CancelledRequest: {},
  Started: { id: Schema.String, mime: Schema.String, startedAt: Schema.Number, request: Schema.Number },
  StartFailed: { reason: CaptureFailureReason, request: Schema.Number },
  RequestedStop: {},
  Stopped: { draft: Schema.NullOr(DraftSummarySchema), reason: StopReason },
  Checkpointed: {
    sequence: Schema.Number,
    durationMs: Schema.Number,
    confirmedChunks: Schema.Number,
    failedChunks: Schema.Number,
    bytes: Schema.Number,
    revision: Schema.Number
  },
  Interrupted: { reason: InterruptionReason, draft: DraftSummarySchema },
  Ended: { reason: CaptureFailureReason },
  Ticked: { elapsedMs: Schema.Number },
  ToggledTags: { value: Schema.Array(Schema.String) },
  WentHidden: {},
  AttemptedLeave: { attempt: Router.Attempt },
  ConfirmedLeave: {},
  CancelledLeave: {},
  ClickedDismissNotice: {},
  /** Works the hold, slide and release with the microphone off. */
  ToggledRehearsal: {}
})

class StartCapture extends Command.Service<StartCapture>()("somna/record/Start", {
  args: { ownerId: Schema.String, tags: Schema.Array(Schema.String), live: Schema.Boolean, request: Schema.Number },
  success: RecordPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const capture = yield* VoiceCaptureService
    return ({ ownerId, tags, live, request }) =>
      capture.start(ownerId, tags, live, privateSignal()).pipe(
        Effect.match({
          onSuccess: (started) =>
            RecordPageMessage.Started({ id: started.id, mime: started.mime, startedAt: started.startedAt, request }),
          onFailure: (error) => RecordPageMessage.StartFailed({ reason: error.reason, request })
        })
      )
  }))
}

/** Stops and waits for every chunk. The reason says whether the draft is left interrupted. */
class StopCapture extends Command.Service<StopCapture>()("somna/record/Stop", {
  args: { reason: StopReason, keepFor: Schema.optionalKey(Schema.String) },
  success: RecordPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const capture = yield* VoiceCaptureService
    return ({ reason, keepFor }) => Effect.gen(function* () {
      const draft = yield* capture.stop(reason)
      if (keepFor && draft?.complete && !draft.interrupted && draft.bytes > 0) {
        // Only a deliberate release after recording started promotes a
        // complete draft. On write failure Review still offers the draft.
        const kept = yield* Effect.tryPromise(() => voice.keep(keepFor, draft.id, draft.revision)).pipe(
          Effect.match({ onSuccess: () => true, onFailure: () => false }))
        if (!kept) return RecordPageMessage.Stopped({ draft: { ...draft, complete: false }, reason: "storage" })
        localChange(keepFor, draft.id)
      }
      return RecordPageMessage.Stopped({ draft, reason })
    })
  }))
}

/** Live pins. Silent: a change is confirmed by the next checkpoint, never claimed here. */
class SetTags extends Command.Service<SetTags>()("somna/record/SetTags", {
  args: { tags: Schema.Array(Schema.String) }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const capture = yield* VoiceCaptureService
    return ({ tags }) => capture.setTags(tags)
  }))
}

class CancelRequest extends Command.Service<CancelRequest>()("somna/record/Cancel", {}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const capture = yield* VoiceCaptureService
    return () => capture.stop("left").pipe(Effect.asVoid)
  }))
}

const eventToMessage = (event: CaptureEvent): typeof RecordPageMessage.Type => {
  switch (event._tag) {
    case "Checkpointed":
      return RecordPageMessage.Checkpointed({
        sequence: event.sequence,
        durationMs: event.durationMs,
        confirmedChunks: event.confirmedChunks,
        failedChunks: event.failedChunks,
        bytes: event.bytes,
        revision: event.revision
      })
    case "Interrupted":
      return RecordPageMessage.Interrupted({ reason: event.reason, draft: event.draft })
    default:
      return RecordPageMessage.Ended({ reason: event.reason })
  }
}

// This counter pairs an in-flight start with its reply within one mounted recorder.
// Keep it across cancellations. The capture service owns durable recording IDs.
const home = (request: number) => ({
  phase: Phase.Idle(),
  request,
  held: null,
  consent: false,
  live: false,
  interval: 0,
  preview: "",
  notice: "",
  tags: [] as Array<string>,
  elapsedMs: 0,
  confirmedChunks: 0,
  failedChunks: 0,
  bytes: 0,
  lastError: null,
  draft: null,
  leaving: null,
  leaveOpen: false,
  rehearsing: false
})

const RecordPageModel = Schema.Struct({
  phase: Phase,
  request: Schema.Number,
  held: Schema.NullOr(Schema.Struct({ pointerId: Schema.Number, y: Schema.Number })),
  consent: Schema.Boolean,
  live: Schema.Boolean,
  interval: Schema.Int,
  preview: Schema.String,
  notice: Schema.String,
  tags: Schema.Array(Schema.String),
  elapsedMs: Schema.Number,
  confirmedChunks: Schema.Number,
  failedChunks: Schema.Number,
  bytes: Schema.Number,
  lastError: Schema.NullOr(CaptureFailureReason),
  draft: Schema.NullOr(Schema.Struct({
    id: Schema.String,
    reason: InterruptionReason,
    durationMs: Schema.Number,
    complete: Schema.Boolean
  })),
  leaving: Schema.NullOr(Router.Attempt),
  leaveOpen: Schema.Boolean,
  rehearsing: Schema.Boolean
})
type RecordPageModel = typeof RecordPageModel.Type

const describeFailure = (reason: CaptureFailure): string => {
  switch (reason) {
    case "denied":
      return "Microphone access was declined. Allow it in your browser, or type your dream instead."
    case "unavailable":
      return "No microphone was found on this phone."
    case "unsupported":
      return "This browser can't record audio. Type your dream instead."
    case "busy":
      return "The microphone is in use by another app. Close it and try again."
    case "storage":
      return "On-device storage didn't answer, so nothing was recorded."
    default:
      return "Recording couldn't start. Try again."
  }
}

const describeInterruption = (reason: Interruption): string => {
  switch (reason) {
    case "hidden":
      return "you left Somna"
    case "track-lost":
      return "the microphone disconnected"
    case "limit":
      return "it reached ten minutes"
    case "left":
      return "you left this screen"
    case "unmounted":
      return "the screen closed"
    case "recorder-error":
      return "the recorder stopped"
    default:
      return "storage stopped answering"
  }
}

/**
 * Foreground voice capture. Nothing records until Start is pressed, and no
 * stop ever keeps a recording: a deliberate Stop opens the draft in Review
 * for an explicit keep or discard, and an interrupted one waits there.
 * While a take runs, its pins keep the place they had when it began, and a
 * rehearsal works the gesture with the microphone off.
 */
export const RecordPage = Html.component({
  name: "RecordPage",
  props: Schema.Struct({ ownerId: Schema.String, theme: Theme }),
  model: RecordPageModel,
  message: RecordPageMessage,
  reads: { preferences: PreferencesProvider },
  restore: false
}).make({
  init: () => home(0),
  update: {
    LiveConsent: ($, { open }) =>
      ($.model.phase._tag === "Idle" && !$.model.rehearsing ||
        $.model.phase._tag === "Recording" && $.model.interval > 0 && !$.model.live)
        ? $.evolve({ consent: open }) : $.model,
    ResumePreview: $ => $.model.phase._tag === "Recording" && $.model.interval > 0 && !$.model.live && $.model.consent
      ? $.evolve({ live: true, interval: $.model.interval + 1, consent: false, notice: "" }) : $.model,
    LivePreview: ($, { id, interval, words }) => {
      const { phase, live } = $.model
      if (!live || phase._tag !== "Recording" || id !== phase.id || interval !== $.model.interval) return $.model
      return words === null
        ? $.evolve({ live: false, notice: "Live text stopped. Recording continues locally. Missed audio won't be sent automatically." })
        : $.evolve({ preview: words })
    },
    StopPreview: ($) => $.evolve({ live: false, notice: "Live text is off. Recording continues on this device." }),
    RequestedStart: ($, { live }) => {
      if ($.model.phase._tag !== "Idle" || $.model.rehearsing || (live && !$.model.consent)) return $.model
      const request = $.model.request + 1
      return $.set({ ...home(request), live, interval: live ? 1 : 0, phase: Phase.Requesting(), tags: $.model.tags }).run(
        StartCapture.make({ ownerId: $.props.ownerId, tags: normalizeTags($.model.tags), live, request }))
    },
    Hold: ($, { pointerId, y }) => {
      if ($.model.phase._tag !== "Idle") return $.model
      // A rehearsal works the same gesture and asks for nothing.
      if ($.model.rehearsing) return $.evolve({ held: { pointerId, y }, notice: "" })
      const request = $.model.request + 1
      return $.set({ ...home(request), held: { pointerId, y }, phase: Phase.Requesting(), tags: $.model.tags }).run(
        StartCapture.make({ ownerId: $.props.ownerId, tags: normalizeTags($.model.tags), live: false, request }))
    },
    Slide: ($, { pointerId, y }) => {
      const { held } = $.model
      if (held?.pointerId !== pointerId || held.y - y < 64) return $.model
      if ($.model.rehearsing) return $.evolve({ held: null, notice: "Slide rehearsed. In a real take, sliding up keeps recording without holding." })
      return $.model.phase._tag === "Recording"
        ? $.evolve({ held: null, notice: "Hands-free. Tap Stop to review the local draft." }) : $.model
    },
    Release: ($, { pointerId, y, cancelled }) => {
      const { phase, held } = $.model
      if (!held || pointerId !== held.pointerId) return $.model
      if ($.model.rehearsing) {
        return $.set({
          ...$.model,
          held: null,
          notice: cancelled
            ? "Rehearsal ended. Nothing was recorded."
            : "Release rehearsed. In a real take, releasing saves the recording for review and sync."
        })
      }
      if (phase._tag === "Requesting") return $.set({ ...home($.model.request), tags: $.model.tags,
        notice: "Released before recording started. Try again when ready." }).run(CancelRequest.make())
      if (phase._tag !== "Recording") return $.model
      if (!cancelled && held.y - y >= 64) return $.evolve({ held: null, notice: "Hands-free. Tap Stop to review the local draft." })
      return $.evolve({ phase: Phase.Stopping({ id: phase.id }), held: null }).run(StopCapture.make(
        cancelled ? { reason: "left" } : { reason: "user", keepFor: $.props.ownerId }))
    },
    CancelledRequest: ($) =>
      $.model.phase._tag === "Requesting"
        ? $.set({ ...home($.model.request), tags: $.model.tags }).run(CancelRequest.make())
        : $.model,
    Started: ($, { id, mime, startedAt, request }) =>
      $.model.phase._tag !== "Requesting" || request !== $.model.request ? $.model : $.set({
        ...$.model,
        phase: Phase.Recording({ id, mime, startedAt }),
        elapsedMs: 0,
        confirmedChunks: 0,
        failedChunks: 0,
        bytes: 0,
        lastError: null,
        draft: null
      }),
    StartFailed: ($, { reason, request }) => $.model.phase._tag !== "Requesting" || request !== $.model.request
      ? $.model : $.set({ ...home($.model.request), tags: $.model.tags, lastError: reason }),
    RequestedStop: ($) => {
      const phase = $.model.phase
      return phase._tag !== "Recording"
        ? $.model
        : $.evolve({ phase: Phase.Stopping({ id: phase.id }) }).run(StopCapture.make({ reason: "user" }))
    },
    Stopped: ($, { draft, reason }) => {
      // Leaving was approved: the draft stays on this device and the navigation goes on.
      if ($.model.leaving !== null) {
        return $.set(home($.model.request)).run(Router.Retry.make({ attempt: $.model.leaving }).pipe(Command.asNoop))
      }
      if (draft === null) return $.set({ ...home($.model.request), tags: $.model.tags })
      // An interrupted capture is never kept. Its draft waits for Review.
      if (reason !== "user") {
        return $.set({
          ...home($.model.request),
          tags: $.model.tags,
          draft: { id: draft.id, reason, durationMs: draft.durationMs, complete: draft.complete }
        })
      }
      return $.set(home($.model.request)).run(Navigation.Review.push({ params: { id: draft.id } }).pipe(Command.asNoop))
    },
    Checkpointed: ($, { durationMs, confirmedChunks, failedChunks, bytes }) =>
      $.model.phase._tag !== "Recording" && $.model.phase._tag !== "Stopping"
        ? $.model
        : $.evolve({ elapsedMs: durationMs, confirmedChunks, failedChunks, bytes }),
    Interrupted: ($, { reason, draft }) =>
      $.model.phase._tag === "Idle"
        ? $.model
        : $.set({
            ...home($.model.request),
            tags: $.model.tags,
            draft: { id: draft.id, reason, durationMs: draft.durationMs, complete: draft.complete }
          }),
    Ended: ($, { reason }) => $.set({ ...home($.model.request), tags: $.model.tags, lastError: reason }),
    Ticked: ($, { elapsedMs }) => ($.model.phase._tag === "Recording" ? $.evolve({ elapsedMs }) : $.model),
    ToggledTags: ($, { value }) => $.evolve({ tags: value }).run(SetTags.make({ tags: value })),
    // Hidden: stop at once and leave the draft interrupted. Return never restarts the microphone.
    WentHidden: ($) => {
      const phase = $.model.phase
      if (phase._tag === "Requesting") return $.set({ ...home($.model.request), tags: $.model.tags }).run(CancelRequest.make())
      return phase._tag !== "Recording"
        ? $.model
        : $.evolve({ phase: Phase.Stopping({ id: phase.id }) })
    },
    AttemptedLeave: ($, { attempt }) =>
      $.model.phase._tag === "Idle" ? $.model : $.evolve({ leaveOpen: true, leaving: attempt }),
    ConfirmedLeave: ($) => {
      if ($.model.leaving === null || $.model.phase._tag !== "Recording") return $.model
      return $.evolve({ phase: Phase.Stopping({ id: $.model.phase.id }), leaveOpen: false }).run(StopCapture.make({ reason: "left" }))
    },
    CancelledLeave: ($) => $.evolve({ leaveOpen: false, leaving: null }),
    ClickedDismissNotice: ($) => ({ ...$.model, draft: null, lastError: null }),
    // Only between takes, never with a finger already on the button.
    ToggledRehearsal: ($) =>
      $.model.phase._tag !== "Idle" || $.model.held !== null
        ? $.model
        : $.evolve({ rehearsing: !$.model.rehearsing, notice: "" })
  },
  subscriptions: ({ model, props }) => [
    captureEvents(eventToMessage),
    model.live && model.phase._tag === "Recording" &&
      livePreview(props.ownerId, model.phase.id, model.phase.mime, model.phase.startedAt, model.interval, model.preview, (words) =>
        RecordPageMessage.LivePreview({ interval: model.interval, id: model.phase._tag === "Recording" ? model.phase.id : "", words })),
    model.phase._tag === "Stopping" && Router.blocked("record-stop"),
    model.phase._tag === "Recording" && captureClock((elapsedMs) => RecordPageMessage.Ticked({ elapsedMs })),
    Subscription.make("suspend-capture", Stream.fromEventListener(window, suspendedEvent)
      .pipe(Stream.map(() => RecordPageMessage.WentHidden()))),
    // While audio is being captured, leaving always asks first.
    model.phase._tag === "Recording" && Router.blocked("record", (attempt) => RecordPageMessage.AttemptedLeave({ attempt }))
  ],
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Record")],
  view: (h, model) => {
    const phase = model.phase
    // The take runs from the first tap until the draft is closed. Its pins and
    // their order hold still for that long; a change waits for the next take.
    const take = phase._tag === "Idle" ? null : String(model.request)
    const tags = TagPicker(h, {
      key: "tags",
      props: {
        ownerId: h.props.ownerId,
        selected: model.tags,
        pins: h.reads.preferences.prefs.pins,
        label: "Tags",
        recording: phase._tag === "Recording",
        ...(take === null ? {} : { take })
      },
      onEmit: {
        Toggled: ({ value }) => RecordPageMessage.ToggledTags({ value }),
        Stop: () => RecordPageMessage.RequestedStop()
      }
    })
    const back = h.a.class("quiet-link").attr("href", AppRoute.Capture.href()).children("Type or tag instead")
    const notice = model.draft !== null
      ? Notice(h, {
          tone: "offline",
          children: [
            model.draft.reason === "storage"
              ? "Saving was not confirmed. Open this recording to check what was kept and try again."
              : `Recording stopped early because ${describeInterruption(model.draft.reason)}. Open the draft to check how much was saved.`,
            h.div.class("vc-notice-actions").children(
              h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Review.href({ params: { id: model.draft.id } })).children("Review now"),
              Button(h, { variant: "quiet", size: "sm", onPress: RecordPageMessage.ClickedDismissNotice() }).children("Later")
            )
          ]
        })
      : model.lastError !== null
      ? Notice(h, {
          tone: "error",
          alert: true,
          children: [
            describeFailure(model.lastError),
            h.div.class("vc-notice-actions").children(back)
          ]
        })
      : null

    return h.div.class("page vc-page", take !== null && "is-taking").children(
      h.section.class("vc-stage").children(
        h.h1.class("vc-title").children(
          phase._tag === "Idle"
            ? model.rehearsing ? "Rehearse the gesture"
            : model.draft === null ? "Record your dream" : "Recording stopped early"
            : phase._tag === "Requesting"
            ? "Waiting for the microphone"
            : phase._tag === "Recording"
            ? "Listening"
            : "Saving the last seconds"
        ),
        h.p.class("vc-sub").children(
          phase._tag === "Stopping" ? "Saving your draft on this device."
            : phase._tag === "Recording"
            ? model.live ? "Live transcription · Sending short clips to the Somna server."
              : model.held ? "Release to keep and sync. Slide up for hands-free." : model.notice || "Audio stays here until you choose Keep recording."
            : phase._tag === "Requesting"
            ? "Allow the microphone to record. Nothing is captured yet."
            : model.rehearsing && model.notice === ""
            ? "The microphone stays off. Hold the button, slide up, then let go."
            : model.notice || (h.reads.preferences.prefs.holdToRecord ? "Release to keep and sync. Slide up for hands-free." : "Speak, then stop. A few words are enough.")
        ),
        h.div.class("vc-timer").attrs({ role: "timer", "aria-live": "off", "aria-label": "Recording time" }).children(
          formatDuration(model.elapsedMs)
        ),
        h.progress.class("vc-progress").attrs({
          max: String(MAX_DURATION_MS),
          value: String(Math.min(model.elapsedMs, MAX_DURATION_MS)),
          "aria-hidden": "true"
        }),
        (h.reads.preferences.prefs.holdToRecord || model.held !== null || model.rehearsing) && h.button.class("mn-btn mn-btn-primary mn-btn-lg vc-hold")
          .attrs({ type: "button", "aria-pressed": model.held ? "true" : "false" })
          .disabled(model.held === null && phase._tag !== "Idle")
          .on("keydown", ({ key }) => key === " " || key === "Enter"
            ? RecordPageMessage.Hold({ pointerId: -1, y: 0 }) : undefined)
          .on("keyup", ({ key }) => key === " " || key === "Enter"
            ? RecordPageMessage.Release({ pointerId: -1, y: 0, cancelled: false }) : undefined)
          .on("blur", RecordPageMessage.Release({ pointerId: -1, y: 0, cancelled: true }))
          .on("pointerdown", ({ pointerId, y, button }) => button === 0 ? RecordPageMessage.Hold({ pointerId, y }) : undefined,
            { capturePointer: true, preventDefault: true })
          .on("pointermove", ({ pointerId, y }) => RecordPageMessage.Slide({ pointerId, y }))
          .on("pointerup", ({ pointerId, y }) => RecordPageMessage.Release({ pointerId, y, cancelled: false }))
          .on("pointercancel", ({ pointerId, y }) => RecordPageMessage.Release({ pointerId, y, cancelled: true }))
          .children(model.held ? "Release to keep ↑" : phase._tag === "Recording" ? "Hands-free" : model.rehearsing ? "Hold to rehearse" : "Hold to record"),
        !model.rehearsing && h.div.class("vc-orb-row").children(
          phase._tag === "Idle"
            ? h.button.attrs({ type: "button", class: "vc-orb", "aria-label": "Start recording" }).on(
                "click",
                RecordPageMessage.RequestedStart({ live: false })
              ).children(Icon(h, Mic))
            : phase._tag === "Requesting"
            ? h.div.class("vc-orb is-waiting").attr("role", "status").children(Spinner(h))
            : h.button
                .attrs({
                  type: "button",
                  class: "vc-orb",
                  ...(phase._tag === "Recording" ? { "data-live": "" } : { "data-stopping": "" }),
                  "aria-label": "Stop recording"
                })
                .disabled(phase._tag === "Stopping")
                .on("click", () => (phase._tag === "Recording" ? RecordPageMessage.RequestedStop() : undefined))
                .children(Icon(h, phase._tag === "Recording" ? Square : CircleStop))
        ),
        !model.rehearsing && h.p.class("vc-orb-label").children(
          phase._tag === "Idle"
            ? "Start recording"
            : phase._tag === "Requesting"
            ? "Waiting…"
            : phase._tag === "Recording"
            ? "Stop"
            : "Saving…"
        ),
        h.p.class("vc-status").attrs({ role: "status", "aria-atomic": "true" }).children(
          phase._tag === "Recording"
            ? model.failedChunks === 0
              ? model.confirmedChunks ? "Draft saved on this device" : "Starting local recording…"
              : `Some audio couldn't be saved (${model.failedChunks} chunks). Stop to keep the rest.`
            : phase._tag === "Stopping"
            ? "Writing the last seconds to this phone…"
            : phase._tag === "Requesting"
            ? "The microphone is off until you allow it."
            : model.rehearsing
            ? "Rehearsal only. The microphone is off and nothing is kept."
            : "The microphone is off."
        ),
        phase._tag === "Idle" && !model.rehearsing &&
          Button(h, { variant: "ghost", onPress: RecordPageMessage.LiveConsent({ open: true }) }).children("Live transcription"),
        phase._tag === "Idle" &&
          Button(h, {
            variant: "ghost",
            onPress: RecordPageMessage.ToggledRehearsal(),
            disabled: model.held !== null
          }).children(model.rehearsing ? "Done rehearsing" : "Rehearse the gesture"),
        phase._tag === "Recording" && !model.live && model.interval > 0 &&
          Button(h, { variant: "ghost", onPress: RecordPageMessage.LiveConsent({ open: true }) }).children("Resume live text…"),
        phase._tag === "Recording" && model.live &&
          h.div.class("vc-live").children(
            h.p.attr("aria-live", "polite").children(model.preview.length > 88
              ? "…" + model.preview.slice(-85).replace(/^\S*\s/, " ")
              : model.preview || "Waiting for the first words…"),
            Button(h, { variant: "quiet", size: "sm", onPress: RecordPageMessage.StopPreview() }).children("Turn off live text")
          ),
        phase._tag === "Requesting" &&
          Button(h, { variant: "ghost", onPress: RecordPageMessage.CancelledRequest() }).children("Cancel")
      ),
      notice,
      h.section.class("vc-tags").children(h.h2.class("vc-tags-title").children("Tags"), tags),
      phase._tag === "Idle" && !notice && h.section.class("vc-quiet").children(back),
      model.consent ? Sheet(h, {
        open: true,
        title: phase._tag === "Recording" ? "Resume live transcription?" : "Transcribe as you speak?",
        description: "For this recording only, Somna will send short audio clips to Whisper on the Somna server while you speak, before you save. Tone detection stays off.",
        onRequestClose: () => RecordPageMessage.LiveConsent({ open: false }),
        children: [
          h.p.class("vr-note").children("Text appears about every six seconds and may miss words. The preview stays with the draft. If live text stops, recording continues locally."),
          h.p.class("vr-note").children("Earlier gaps stay on this phone until you choose Keep. Discarding can't recall clips already sent. MP4 decoding may use a temporary file. Check live activity in the Logbook."),
          phase._tag === "Recording"
            ? Button(h, { variant: "primary", onPress: RecordPageMessage.ResumePreview() }).children("Send new clips only")
            : Button(h, { variant: "primary", onPress: RecordPageMessage.RequestedStart({ live: true }) }).children("Start live recording"),
          Button(h, { variant: "quiet", onPress: RecordPageMessage.LiveConsent({ open: false }) }).children("Cancel")
        ]
      }) : Sheet(h, {
        open: model.leaveOpen,
        title: "Leave while recording?",
        description: "Your recording stops here and is kept as a draft on this device. Review it to keep or discard it.",
        onRequestClose: () => RecordPageMessage.CancelledLeave(),
        children: [
          h.div.class("composer-actions").children(
            Button(h, { variant: "tonal", class: "mn-wide", onPress: RecordPageMessage.CancelledLeave() }).children("Keep recording"),
            Button(h, { variant: "danger", class: "mn-wide", onPress: RecordPageMessage.ConfirmedLeave() }).children("Stop and leave")
          )
        ]
      })
    )
  }
}).pipe(
  // One capture per screen: its scope ends with the screen, releasing the microphone.
  Component.provide(
    Layer.mergeAll(StartCapture.layer, StopCapture.layer, SetTags.layer, CancelRequest.layer).pipe(
      Layer.provideMerge(VoiceCaptureService.layer)
    ),
    { local: true }
  )
)
