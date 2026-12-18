import { Labels } from "../tags/Labels.ts"
import type { Html } from "effect/ui/html"
import { ArrowLeft, AudioLines, Check, ChevronRight, Clock3, Copy, Mic, NotebookPen, Trash2 } from "lucide"
import type { VoiceItem } from "../../../../packages/domain/src/voice.ts"
import { Button, ChoiceGroup, Icon, Notice, Sheet, Spinner, TextArea, TextField } from "../../../../packages/ui/src/index.ts"
import { formatStamp, DREAM_LIMITS } from "../domain/Dream.ts"
import { TagPicker } from "../journal/TagPicker.ts"
import { AppRoute } from "../routes.ts"
import { DAY, type Purpose } from "./Analysis.ts"
import { Player, recordingLength } from "./Recordings.ts"
import { AudioStatus } from "../sync/Views.ts"
import { QueueView } from "./QueueView.ts"
import { Message as M, finalContent, type ReviewModel } from "./Review.ts"

type H = Html.H<M>
const fullDate = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "long" })
const expires = (value: number) => fullDate.format(value)

const retentionNotice = (h: H, model: ReviewModel) => {
  const { policy, revision } = model.defaults
  const previous = model.item?.review
  if (previous?.policyRevision === revision && policy.aiDays === model.days && policy.aiScope === model.scope) return null
  if (!previous && policy.aiDays === model.days && policy.aiScope === model.scope) return null
  return h.p.class("vr-note").attr("role", "status").children(
    previous && previous.policyRevision !== revision ? "Account settings have changed since your last review. " : "",
    `The current default is ${policy.aiDays} days, ${policy.aiScope === "all" ? "everywhere" : "cloud only"}. `,
    `This review uses ${model.days} days, ${model.scope === "all" ? "everywhere" : "cloud only"}.`
  )
}

const back = (h: H) => h.a.class("back-link").attr("href", AppRoute.ReviewQueue.href())
  .children(Icon(h, ArrowLeft), "Awaiting review")

const consent = (h: H, purpose: Purpose, online: boolean) => {
  const words = purpose === "transcribe"
  return Sheet(h, {
    open: true,
    title: words ? "Allow transcription?" : "Allow vocal tone detection?",
    description: words
      ? "Somna will send this saved recording to the Somna server for Whisper transcription. This request does not use tone detection."
      : "Somna will send this saved recording to the Somna server to measure pauses and volume. This request produces no transcript.",
    onRequestClose: () => M.CloseDialog(),
    children: [
      h.p.class("vr-note").children("Processor on ", location.origin, ". Wait for the recording to sync before processing."),
      h.p.class("vr-note").children("This is separate from syncing your recording. No outside provider receives audio. MP4 decoding may use a temporary file."),
      !online && h.p.class("vr-note").children("Offline now. Stay on this screen to send when you reconnect, or review later."),
      h.p.class("vr-note").children("Remembering skips this question for this tool on this account. Each recording still needs your tap."),
      Button(h, { variant: "primary", onPress: M.Allow({ purpose, persist: false }) }).children("Allow once"),
      Button(h, { variant: "tonal", onPress: M.Allow({ purpose, persist: true }) }).children("Allow and remember"),
      Button(h, { variant: "quiet", onPress: M.CloseDialog() }).children("No thanks")
    ]
  })
}

const dialog = (h: H, model: ReviewModel, item: VoiceItem, ownerId: string) => {
  const close = () => M.CloseDialog()
  switch (model.dialog) {
    case null: return null
    case "tone":
    case "transcribe": return consent(h, model.dialog, model.online)
    case "words": return null
    case "leave": return Sheet(h, {
      open: true, title: "Leave this review?",
      description: "The recording stays here. Unsaved changes and pending requests will be lost.",
      onRequestClose: close, children: [
        Button(h, { variant: "primary", onPress: M.CloseDialog() }).children("Keep reviewing"),
        Button(h, { variant: "ghost", onPress: M.Leave() }).children("Leave without changes")
      ]
    })
    case "trash": return Sheet(h, {
      open: true, title: "Discard audio and delete this dream?",
      description: "Audio, the transcript and any tone suggestion will be permanently discarded. Only the notes and tags below can be restored.",
      onRequestClose: close, children: [
        h.div.class("vr-preview").children(
          h.span.class("vr-label").children(formatStamp(item.createdAt)),
          item.notes.trim() && h.p.class("vr-words").children(item.notes.trim()),
          item.tags.length > 0 && Labels(h, { key: "recoverable-tags", props: { ownerId, tags: item.tags } })
        ),
        h.p.class("vr-note").children("The notes and tags move to Recently Deleted for 30 days from sync. Restoring them cannot undo the audio removal. Other devices need to reconnect to remove their copies."),
        Button(h, { variant: "tonal", onPress: M.CloseDialog() }).children("Cancel and keep both"),
        Button(h, { variant: "danger", onPress: M.ClickedAction({ action: "trash" }) }).children("Discard audio and delete dream")
      ]
    })
    case "discard": return Sheet(h, {
      open: true, title: "Discard this recording?",
      description: item.state === "kept"
        ? "Permanently discard the audio, transcript, tone, notes and tags across your account. Nothing moves to Recently Deleted. Other devices remove copies when they sync."
        : "This removes the draft and its audio from this device. No journal entry will be created.",
      onRequestClose: close, children: [
        h.p.class("vr-note").children(formatStamp(item.createdAt), " · ", recordingLength(item)),
        Button(h, { variant: "tonal", onPress: M.CloseDialog() }).children("Keep recording"),
        Button(h, { variant: "danger", onPress: M.ClickedAction({ action: "discard" }) }).children("Discard permanently")
      ]
    })
    case "confirm": {
      const { text, tags, approval, valid } = finalContent(model, item)
      return Sheet(h, {
        open: true, title: "Review & Wipe",
        description: "Check exactly what will be saved. Once the entry is saved, the audio on this device will be removed. You can't undo this.",
        onRequestClose: close, children: [
          h.div.class("vr-preview").children(
            h.span.class("vr-label").children(formatStamp(item.createdAt)),
            text && h.p.class("vr-words").children(text),
            tags.length > 0 && Labels(h, { key: "tag-labels", props: { ownerId: ownerId, tags: tags } }),
            approval && h.div.class("vr-derived").children(
              retentionNotice(h, model),
              approval.transcript && h.p.class("vr-words").children(approval.transcript),
              approval.tone && h.p.children("Vocal tone · ", approval.tone),
              h.p.class("vr-note").children(model.scope === "cloud"
                ? "The server copy expires around " : "Suggestions expire on the server and your devices around ",
                expires(model.previewAt + approval.days * DAY), "."),
              !text && !tags.length && h.p.class("vr-note").children(model.scope === "cloud"
                ? "A new device will have only the date after expiry. Existing devices can keep their copies."
                : "Only the date will remain after expiry. Add your own note or tag to keep more.")
            ),
            item.tone && !item.toneApproved && h.p.class("vr-note").children("Unconfirmed voice tone will be left out.")
          ),
          h.p.class("vr-note").children("The server removes its audio when this change syncs. Offline devices remove their copies when they reconnect."),
          Button(h, { variant: "primary", disabled: !valid, onPress: M.ClickedAction({ action: "confirm" }) })
            .children("Save and wipe audio"),
          Button(h, { variant: "ghost", onPress: M.CloseDialog() }).children("Back to editing")
        ]
      })
    }
  }
}

const tools = (h: H, model: ReviewModel, item: VoiceItem) => {
  const pendingFor = (purpose: Purpose) => model.requests.some(t => t.purpose === purpose)
  return h.section.class("vr-section").children(
    h.h2.class("vr-heading").children("Listen for details"),
    h.p.class("vr-note").children("Choose either tool or write your own notes. Each tool uses the saved audio independently."),
    model.requests.map(pending => h.div.class("vr-tool").key(pending.purpose).attr("role", "status").children(
      h.p.class("status-row").children(Spinner(h), model.online
        ? pending.purpose === "tone" ? "Measuring pauses and volume…" : "Transcribing…"
        : (pending.purpose === "tone" ? "Tone" : "Transcription") + " is waiting for a connection. Leaving cancels this request unless you queue it."),
      !model.online && !model.dirty && !(pending.purpose === "tone" ? item.tone : item.transcript) &&
        h.div.children(
          h.p.class("vr-note").children("Queue this request to send once when Somna is open and synced, even after restarting. Saving changes or requesting the same tool again cancels it. You can also cancel in the Logbook."),
          Button(h, { variant: "tonal", onPress: M.QueueRequest({ purpose: pending.purpose }) }).children(model.requests.length > 1 ? "Queue request" : "Queue and leave")
        ),
      Button(h, { variant: "ghost", onPress: M.CancelRequest({ purpose: pending.purpose }) }).children(pending.purpose === "tone" ? "Cancel tone" : "Cancel transcription")
    )),
    h.div.class("vr-tools").children(
      h.div.class("vr-language").children(
        h.span.class("mn-label").children("Spoken language"),
        ChoiceGroup(h, {
          key: "language", label: "Spoken language", value: model.language,
          items: [{ value: "auto", label: "Auto" }, { value: "en", label: "English" }, { value: "nl", label: "Dutch" }],
          onPicked: (value) => M.UpdatedLanguage({ language: value === "en" || value === "nl" ? value : "auto" })
        })
      ),
      h.div.class("vr-actions").children(
        Button(h, { variant: "tonal", disabled: !item.chunks || pendingFor("transcribe"), onPress: M.Ask({ purpose: "transcribe" }) })
          .children(Icon(h, NotebookPen), item.transcript ? "Transcribe again" : "Transcribe"),
        Button(h, { variant: "tonal", disabled: !item.chunks || pendingFor("tone"), onPress: M.Ask({ purpose: "tone" }) })
          .children(Icon(h, AudioLines), item.tone ? "Check tone again" : "Detect tone")
      ),
      (["transcribe", "tone"] as const).map((purpose) => model.permissions[purpose] &&
        Button(h, { variant: "quiet", size: "sm", onPress: M.Forget({ purpose }) })
          .children(purpose === "transcribe" ? "Forget transcription permission" : "Forget tone permission"))
    ),
    model.suggestions.map(suggestion => h.div.class("vr-tool").key("suggestion-" + suggestion.purpose).children(
      h.strong.children(suggestion.purpose === "tone" ? "New tone suggestion" : "New transcript"),
      h.p.class("vr-words").children(suggestion.value),
      h.div.class("vr-actions").children(
        Button(h, { onPress: M.UseSuggestion({ purpose: suggestion.purpose }) }).children("Use new version"),
        Button(h, { variant: "quiet", onPress: M.DismissSuggestion({ purpose: suggestion.purpose }) }).children("Keep current")
      )
    )),
    (item.transcript || model.edited) && h.div.class("vr-tool").children(
      TextArea(h, {
        key: "transcript", label: "Transcript", value: item.transcript, error: null, rows: 5,
        maxlength: DREAM_LIMITS.textMaxLength, onUpdate: (text) => M.UpdatedTranscript({ text })
      }),
      h.p.class("vr-note").children("Check the words, especially where the language changes. Editing alone keeps the expiry date."),
      model.edited && item.transcript.trim() && h.button.class("vr-switch").attrs({ type: "button", "aria-pressed": model.permanent ? "true" : "false" })
        .on("click", M.TogglePermanent()).children(
          h.span.class("vr-box").children(model.permanent && Icon(h, Check)), "Keep as journal text"),
      model.permanent && h.p.class("vr-note").children("Your edited version will stay with your own notes without an expiry date."),
      Button(h, { variant: "quiet", size: "sm", onPress: M.RemovedTranscript() }).children("Remove transcript")
    ),
    (item.tone || model.editingTone) && h.div.class("vr-tool").children(
      TextField(h, { key: "tone", label: "Vocal tone", value: item.tone, error: null, maxlength: 240,
        onUpdate: (text) => M.UpdatedTone({ text }) }),
      h.p.class("vr-note").children("This describes the sound of the recording. Only you know how the dream felt."),
      h.div.class("vr-actions").children(
        Button(h, { variant: item.toneApproved ? "tonal" : "primary", disabled: !item.tone.trim(), onPress: M.ApprovedTone() })
          .children(item.toneApproved ? "Undo confirmation" : "Confirm tone"),
        Button(h, { variant: "quiet", onPress: M.DismissedTone() }).children("Dismiss tone")
      ),
      item.toneApproved && h.p.class("vr-note").children("Confirmed · included in your review")
    )
  )
}

type Held = NonNullable<ReviewModel["held"]>

/** Sheets for words that exist only on this screen. */
const heldDialog = (h: H, model: ReviewModel) => {
  const close = () => M.CloseDialog()
  const keep = Button(h, { variant: "primary", onPress: M.CloseDialog() }).children("Keep my words")
  switch (model.dialog) {
    case "leave": return Sheet(h, {
      open: true, title: "Leave without your words?",
      description: "Your unsaved words exist only on this screen. Copy them before leaving, or stay to decide.",
      onRequestClose: close, children: [
        keep,
        Button(h, { variant: "ghost", onPress: M.Leave() }).children("Leave and drop them")
      ]
    })
    case "words": return Sheet(h, {
      open: true, title: "Discard your unsaved words?",
      description: "These words were never saved. After this they can’t be recovered.",
      onRequestClose: close, children: [
        keep,
        Button(h, { variant: "danger", onPress: M.Dropped() }).children("Discard my words")
      ]
    })
    default: return null
  }
}

/** The recording left while the person was writing. Their own words stay to review, copy or drop. */
const heldView = (h: H, model: ReviewModel, held: Held, ownerId: string) => {
  const entry = model.entry
  return h.div.class("page page-review").children(
    h.header.class("page-head").children(back(h), h.h1.class("page-title").children("Recording removed")),
    h.div.class("page-body vr-stack").children(
      Notice(h, { tone: "info", alert: true, children: [
        "The audio was removed on another device while you were writing. Your unsaved words are still here. They have not been saved."
      ] }),
      h.section.class("vr-section").children(
        h.h2.class("vr-heading").children("Your words"),
        h.p.class("vr-note").children("These changes exist only on this screen. Compare them with your journal below."),
        held.text
          ? h.textarea.class("mn-input mn-textarea").attrs({ readonly: "", rows: "5", "aria-label": "Your unsaved words" }).value(held.text)
          : null,
        held.tags.length > 0 && Labels(h, { key: "held-tags", props: { ownerId, tags: held.tags } }),
        Button(h, { variant: "primary", size: "lg", disabled: !held.text, onPress: M.Copy() })
          .children(Icon(h, Copy), "Copy my words"),
        model.info && h.p.class("vr-note").attr("role", "status").children(model.info),
        model.error && Notice(h, { tone: "error", alert: true, children: [model.error] })
      ),
      h.section.class("vr-section").children(
        h.h2.class("vr-heading").children("Now in your journal"),
        entry
          ? h.div.class("vr-preview").children(
              h.span.class("vr-label").children(formatStamp(entry.createdAt)),
              entry.text && h.p.class("vr-words").children(entry.text.length > 240 ? entry.text.slice(0, 240) + "…" : entry.text),
              entry.tags.length > 0 && Labels(h, { key: "entry-tags", props: { ownerId, tags: entry.tags } }),
              h.a.class("mn-btn mn-btn-tonal").attr("href", AppRoute.Dream.href({ params: { id: entry.id } }))
                .children("Review the dream", Icon(h, ChevronRight))
            )
          : h.p.class("vr-note").children("No dream from this recording is in your journal yet."),
        entry && Button(h, { variant: "primary", disabled: !!model.saving, onPress: M.Append() })
          .children(model.saving ? "Adding…" : "Add my words and tags to this dream"),
        Button(h, { variant: "quiet", class: "vr-discard", disabled: !!model.saving, onPress: M.ShowDrop() }).children(Icon(h, Trash2), "Discard my words")
      ),
      heldDialog(h, model)
    )
  )
}

const finished = (h: H, model: ReviewModel, ownerId: string) => h.div.class("empty vr-result").attr("role", "status").children(
  Icon(h, model.outcome === "later" ? Clock3 : Check),
  h.h1.class("empty-title").children(model.outcome === "queued" ? "Voice request queued" : model.outcome === "later" ? "Ready for later"
    : model.outcome === "trash" ? "Dream moved to Recently Deleted"
    : model.outcome === "confirm" ? "Dream saved" : "Recording discarded"),
  model.rescued && h.div.class("vr-preview").children(
    h.span.class("vr-label").children(formatStamp(model.rescued.createdAt)),
    model.rescued.tags.length > 0 && Labels(h, { key: "rescued", props: { ownerId, tags: model.rescued.tags } })
  ),
  h.p.class("empty-text").children(model.outcome === "queued"
    ? "Open Somna on this device when connected. Check the request or cancel from the Logbook. Results still need your review."
    : model.outcome === "later"
    ? "You'll find this recording under Awaiting review in your Logbook."
    : model.rescued ? "Saved without audio at the original recording time. The draft audio was discarded."
    : "Audio removed from this device. Other copies require separate confirmation."),
  (model.outcome === "confirm" || model.outcome === "discard" || model.outcome === "trash") &&
    h.a.class("mn-btn mn-btn-ghost").attr("href", AppRoute.Settings.href()).children("View synced audio receipts", Icon(h, ChevronRight)),
  model.outcome === "trash" && h.a.class("mn-btn mn-btn-primary").attr("href", AppRoute.Settings.href())
    .children("View Recently Deleted", Icon(h, ChevronRight)),
  model.dreamId && h.a.class("mn-btn mn-btn-primary").attr("href", AppRoute.Dream.href({ params: { id: model.dreamId } }))
    .children("Open dream", Icon(h, ChevronRight)),
  h.a.class("mn-btn mn-btn-ghost").attr("href", AppRoute.Logbook.href()).children("Back to Logbook")
)

export const reviewView = (h: H, model: ReviewModel, ownerId: string, pins: ReadonlyArray<string>, visit: number | null) => {
  const item = model.item
  if (model.outcome) return finished(h, model, ownerId)
  if (model.uncertain) return h.div.class("empty vr-result").attr("role", "alert").children(
    h.h1.class("empty-title").children("Waiting for confirmation"),
    h.p.class("empty-text").children("Check the original decision and its audio cleanup before continuing."),
    Button(h, { variant: "primary", disabled: !!model.saving, onPress: M.CheckApproval() })
      .children(model.saving ? "Checking…" : "Check this review")
  )
  if (model.cleanup) return h.div.class("empty vr-result").attr("role", "alert").children(
    h.h1.class("empty-title").children(model.cleanup === "confirm" ? "Dream saved · Cleanup pending" : "Cleanup pending"),
    h.p.class("empty-text").children("The recording was removed. Somna couldn't verify deletion of its local encryption key. Retry now or reopen the journal."),
    Button(h, { variant: "primary", disabled: !!model.saving, onPress: M.CheckApproval() })
      .children(model.saving ? "Checking…" : "Retry key removal")
  )
  if (model.held) return heldView(h, model, model.held, ownerId)
  if (!item && model.saving) return h.div.class("empty vr-result").attr("role", "status").children(
    Spinner(h), h.p.class("empty-text").children("Finishing your original review…")
  )
  if (!item) return h.div.class("page").children(
    h.header.class("page-head").children(back(h)),
    h.div.class("empty").children(
      model.loading ? Spinner(h) : h.h1.class("empty-title").children(model.error ? "Couldn't open recording" : "Recording unavailable"),
      !model.loading && h.p.class("empty-text").children(model.error ?? "This recording is no longer in this journal."),
      model.error && Button(h, { onPress: M.Reload() }).children("Try again"),
      !model.error && model.entry && h.a.class("mn-btn mn-btn-ghost").attr("href", AppRoute.Dream.href({ params: { id: model.entry.id } }))
        .children("Open the dream", Icon(h, ChevronRight))
    )
  )
  const kept = item.state === "kept"
  const content = finalContent(model, item)
  const busy = model.saving !== null || model.loading
  const missing = item.bytes === 0
  const rescue = missing || (!kept && (!item.playableMs || item.interrupted))
  return h.div.class("page page-review").children(
    h.header.class("page-head").children(
      back(h),
      h.h1.class("page-title").children(kept ? "Review & Wipe" : item.interrupted ? "Interrupted recording" : "Your recording")
    ),
    h.div.class("page-body vr-stack").children(
      h.section.class("vr-player").children(
        h.div.class("vr-meta").children(Icon(h, Mic), formatStamp(item.createdAt), " · ", recordingLength(item)),
        visit !== null && !missing && item.chunks > 0 && Player(h, { key: visit + ":" + item.id, props: { ownerId, id: item.id } }),
        visit !== null && kept && !rescue && AudioStatus(h, { key: visit + ":" + item.id, props: { ownerId, id: item.id } }),
        h.p.class("vr-note").children(missing ? "No audio was saved. You can still keep your own words or tags."
          : !kept && !item.playableMs ? "Couldn’t verify playable audio here. Keep just your notes or tags, or leave this as a draft."
          : item.interrupted ? "Playback may be incomplete. Listen before you decide what to keep."
          : kept ? !item.chunks ? "You can review your notes and tags here. Voice tools need a local copy."
            : "Kept until you confirm or discard." : "Local draft · Keep or discard when you're ready."),
        model.liveSummary ? h.p.class("vr-note").children(model.liveSummary) :
        !kept && item.analysisUntil !== undefined && h.p.class("vr-note").children(
          "Live text was enabled. Short clips may have reached the Somna server. ",
          item.transcript ? "Check the partial transcript after keeping this recording. It may miss the last few seconds." : "No preview was captured."
        )
      ),
      QueueView(h, { key: "requests", props: { owner: ownerId, recording: item.id } }),
      model.error && Notice(h, { tone: "error", alert: true, children: [model.error] }),
      model.info && h.p.class("vr-note").attr("role", "status").children(model.info),
      busy && h.p.class("status-row").attr("role", "status").children(Spinner(h),
        model.saving === "confirm" ? "Saving before removing audio…" : "Updating recording…"),
      h.div.class("vr-stack").attr("inert", busy || model.uncertain ? "" : undefined).children(
        !kept && !!item.playableMs && h.div.class("vr-section").children(
          item.tags.length > 0 && Labels(h, { key: "tag-labels", props: { ownerId: ownerId, tags: item.tags } }),
          Button(h, { variant: "primary", size: "lg", disabled: model.dirty, onPress: M.ClickedAction({ action: "keep" }) }).children(item.interrupted ? "Keep playable audio" : "Keep recording"),
          h.p.class("vr-note").children(model.dirty ? "These edits are for saving notes and tags without the audio."
            : item.interrupted
            ? "Keeping syncs the readable part to your account. An unreadable remainder cannot be recovered. You can also save only your notes and tags below."
            : "Keeping syncs this recording to your account when connected. Transcription and tone detection each need your permission."),
          h.a.class("mn-btn mn-btn-ghost").attr("href", AppRoute.ReviewQueue.href()).children("Leave as draft")
        ),
        !kept && !item.playableMs && !missing && !model.dirty && Button(h, { variant: "ghost", onPress: M.Reload() }).children("Check audio again"),
        kept && !rescue && tools(h, model, item),
        (kept || rescue) && h.section.class("vr-section").children(
          TextArea(h, {
            key: "notes", label: "Your notes", placeholder: "A few words you remember…", rows: 4,
            value: item.notes, error: null, maxlength: DREAM_LIMITS.textMaxLength, onUpdate: (text) => M.UpdatedNotes({ text })
          }),
          TagPicker(h, { key: "tags", props: { ownerId, selected: item.tags, pins, label: "Dream tags" },
            onEmit: { Stop: () => undefined, Toggled: ({ value }) => M.UpdatedTags({ tags: value }) } }),
          content.approval && h.div.class("vr-section vr-language").children(
            h.h2.class("vr-heading").children("Keep approved suggestions for"),
            retentionNotice(h, model),
            ChoiceGroup(h, { key: "days", label: "Keep approved suggestions for", value: String(model.days),
              items: [7, 30, 90].map((days) => ({ value: String(days), label: days + " days" })),
              onPicked: (days) => M.UpdatedDays({ days: days === "7" ? 7 : days === "90" ? 90 : 30 }) }),
            ChoiceGroup(h, { key: "expiry", label: "Where suggestions expire", value: model.scope,
              items: [{ value: "cloud", label: "Cloud only" }, { value: "all", label: "Everywhere" }],
              onPicked: (value) => M.UpdatedScope({ scope: value === "all" ? "all" : "cloud" }) }),
            h.p.class("vr-note").children(model.scope === "cloud"
              ? "Existing device copies stay private after cloud expiry. Your notes and tags stay."
              : "Each device removes suggestions at expiry or next use. Your notes and tags stay.")
          ),
          item.analysisUntil !== undefined && (item.transcript || item.tone) &&
            h.p.class("vr-note").children("Unapproved suggestions expire by ", expires(item.analysisUntil), " local time."),
          !content.valid && h.p.class("vr-note").children(
            !item.notes && !item.tags.length && !item.transcript && !item.toneApproved
              ? "Add a note or tag, use a transcript or confirm a tone before wiping."
              : "Shorten your entry or use fewer tags to continue."),
          Button(h, { variant: "primary", size: "lg", disabled: model.requests.length > 0 || !content.valid, onPress: M.ClickedAction({ action: "confirm" }) })
            .children(rescue ? "Keep notes and tags" : "Review & Wipe"),
          kept && Button(h, { variant: "ghost", disabled: model.requests.length > 0, onPress: M.ClickedAction({ action: "later" }) })
            .children(Icon(h, Clock3), "Review later")
        ),
        kept && (!!item.notes.trim() || item.tags.length > 0) &&
          Button(h, { variant: "ghost", disabled: model.requests.length > 0, onPress: M.ShowTrash() })
            .children("Move notes and tags to Recently Deleted"),
        Button(h, { variant: "quiet", class: "vr-discard", disabled: model.requests.length > 0, onPress: M.ShowDiscard() })
          .children(Icon(h, Trash2), "Discard recording")
      ),
      dialog(h, model, item, ownerId)
    )
  )
}
