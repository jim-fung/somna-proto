import { ArrowLeft, Check, Pencil, Trash2 } from "lucide"
import { Effect, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Router, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Notice, Sheet, Spinner, TextArea, TextField, Theme } from "../../../../packages/ui/src/index.ts"
import {
  DREAM_LIMITS,
  MAX_TITLE,
  Dream,
  SaveInput,
  composeDream,
  formatStamp,
  formatTime,
  normalizeTags,
  paragraphs,
  parseDream,
  JournalTag
} from "../domain/Dream.ts"
import { Journal, JournalCode, certainlyNotCommitted, describeCode } from "../journal/Journal.ts"
import { GetDream, failureText } from "../journal/Status.ts"
import { TagPicker, TagPickerEvents } from "../journal/TagPicker.ts"
import { AppRoute } from "../routes.ts"
import { Versions } from "../sync/Views.ts"
import { Questions } from "../trainer/Questions.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { actOnTrash, trashAction } from "../privacy/Shared.ts"

const Navigation = Router.navigable(AppRoute)

const Mode = UiSchema.TaggedEnum({ Reading: {}, Editing: {} })

/** Where an edit stands. Only a committed revision is ever called saved. */
const Save = UiSchema.TaggedEnum({
  Saving: {},
  Uncertain: {},
  Checking: {},
  Missing: {},
  Rejected: { code: JournalCode }
})

export const DreamPageMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  ClickedCancel: {},
  UpdatedTitle: { title: Schema.String },
  UpdatedBody: { body: Schema.String },
  ToggledTags: { value: Schema.Array(Schema.String) },
  RequestedSave: {},
  RequestedRetry: {},
  RequestedCheck: {},
  SucceededSave: { dream: Dream },
  RejectedSave: { code: JournalCode, input: SaveInput },
  UncertainSave: { code: JournalCode, input: SaveInput },
  CheckedSave: { dream: Schema.NullOr(Dream) },
  FailedCheck: {},
  ClickedBackToEdit: {},
  AttemptedLeave: { attempt: Router.Attempt },
  ConfirmedDiscard: {},
  CancelledDiscard: {},
  ClickedRetryLoad: {},
  ClickedTrash: {},
  ConfirmedTrash: {},
  CancelledTrash: {},
  Trashed: {},
  TrashFailed: {}
})

class SaveEdit extends Command.Service<SaveEdit>()("somna/dream/Save", {
  args: {
    ownerId: Schema.String,
    id: Schema.String,
    title: Schema.String,
    body: Schema.String,
    tags: Schema.Array(Schema.String),
    createdAt: Schema.Number,
    baseRevision: Schema.Number,
    // Set on a retry: the same intent and operation id, never a fresh one.
    again: Schema.NullOr(SaveInput)
  },
  success: DreamPageMessage,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId, id, title, body, tags, createdAt, baseRevision, again }) => {
      const input: SaveInput = again ?? {
        operationId: crypto.randomUUID(),
        id,
        text: composeDream(title, body),
        tags: [...tags],
        createdAt,
        baseRevision
      }
      return journal.save(ownerId, input).pipe(
        Effect.match({
          onSuccess: (dream) => DreamPageMessage.SucceededSave({ dream }),
          onFailure: (error) =>
            certainlyNotCommitted(error.code)
              ? DreamPageMessage.RejectedSave({ code: error.code, input })
              : DreamPageMessage.UncertainSave({ code: error.code, input })
        })
      )
    }
  }))
}

class CheckEdit extends Command.Service<CheckEdit>()("somna/dream/Check", {
  args: { ownerId: Schema.String, operationId: Schema.String },
  success: DreamPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId, operationId }) =>
      journal.lookup(ownerId, operationId).pipe(
        Effect.match({
          onSuccess: (dream) => DreamPageMessage.CheckedSave({ dream }),
          onFailure: () => DreamPageMessage.FailedCheck()
        })
      )
  }))
}

/** Moves a saved dream to Recently Deleted. The journal refetches once it has gone. */
class TrashDream extends Command.Service<TrashDream>()("somna/dream/Trash", {
  args: { ownerId: Schema.String, id: Schema.String },
  success: DreamPageMessage,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id }) =>
      actOnTrash(ownerId, id, trashAction()).pipe(
        Effect.match({
          onSuccess: () => DreamPageMessage.Trashed(),
          onFailure: () => DreamPageMessage.TrashFailed()
        })
      )
  }))
}

const DreamPageModel = Schema.Struct({
  mode: Mode,
  title: Schema.String,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  save: Schema.NullOr(Save),
  input: Schema.NullOr(SaveInput),
  discardOpen: Schema.Boolean,
  leaving: Schema.NullOr(Router.Attempt),
  attempt: Schema.Number,
  justSaved: Schema.Boolean,
  trashOpen: Schema.Boolean,
  trashing: Schema.Boolean,
  trashFailed: Schema.Boolean
})
type DreamPageModel = typeof DreamPageModel.Type

const current = (result: AsyncResult.AsyncResult<Dream, unknown>): Dream | null =>
  AsyncResult.isSuccess(result) ? result.value : null

const sameTags = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((tag, i) => tag === b[i])

const canSave = (title: string, body: string, tags: ReadonlyArray<string>): boolean =>
  (title.trim() !== "" || body.trim() !== "" || tags.length > 0) &&
  composeDream(title, body).length <= DREAM_LIMITS.textMaxLength &&
  title.length <= MAX_TITLE

const inFlight = (save: typeof Save.Type | null): boolean =>
  save !== null && (save._tag === "Saving" || save._tag === "Uncertain" || save._tag === "Checking")

const blank: DreamPageModel = {
  mode: Mode.Reading(),
  title: "",
  body: "",
  tags: [],
  save: null,
  input: null,
  discardOpen: false,
  leaving: null,
  attempt: 0,
  justSaved: false,
  trashOpen: false,
  trashing: false,
  trashFailed: false
}

/** Back to reading the committed dream, with nothing of the draft left. */
const readingModel = (model: DreamPageModel): DreamPageModel => ({ ...blank, attempt: model.attempt, justSaved: model.justSaved })

const dirty = (model: DreamPageModel, dream: Dream | null): boolean => {
  if (dream === null) return false
  const { title, body } = parseDream(dream.text)
  return title !== model.title || body !== model.body || !sameTags(dream.tags, model.tags)
}

/**
 * Read one dream, or reopen and edit it. The original capture time stays;
 * a committed revision is the only thing called saved.
 */
export const DreamPage = Html.component({
  name: "DreamPage",
  props: Schema.Struct({ ownerId: Schema.String, id: Schema.String, theme: Theme }),
  model: DreamPageModel,
  message: DreamPageMessage,
  reads: { preferences: PreferencesProvider },
  restore: false,
  queries: {
    dream: { query: GetDream, args: ({ props, model }) => ({ ownerId: props.ownerId, id: props.id, attempt: model.attempt }) }
  }
}).make({
  init: () => blank,
  update: {
    ClickedEdit: ($) => {
      const dream = current($.queries.dream)
      if (dream === null) return $.model
      const { title, body } = parseDream(dream.text)
      return { ...$.model, mode: Mode.Editing(), title, body, tags: [...dream.tags], save: null, input: null, discardOpen: false, justSaved: false }
    },
    ClickedCancel: ($) => (dirty($.model, current($.queries.dream)) ? $.evolve({ discardOpen: true }) : readingModel($.model)),
    // A new edit starts a new intent from a save that certainly did not commit.
    UpdatedTitle: ($, { title }) => (inFlight($.model.save) ? $.model : { ...$.model, title, save: null, input: null }),
    UpdatedBody: ($, { body }) => (inFlight($.model.save) ? $.model : { ...$.model, body, save: null, input: null }),
    ToggledTags: ($, { value }) => (inFlight($.model.save) ? $.model : { ...$.model, tags: value, save: null, input: null }),
    RequestedSave: ($) => {
      const dream = current($.queries.dream)
      if (dream === null || $.model.mode._tag !== "Editing" || inFlight($.model.save)) return $.model
      if (!dirty($.model, dream) || !canSave($.model.title, $.model.body, $.model.tags)) return $.model
      return $.evolve({ save: Save.Saving(), input: null }).run(
        SaveEdit.make({
          ownerId: $.props.ownerId,
          id: $.props.id,
          title: $.model.title.trim(),
          body: $.model.body.trim(),
          tags: normalizeTags($.model.tags),
          createdAt: dream.createdAt,
          baseRevision: dream.revision,
          again: null
        })
      )
    },
    RequestedRetry: ($) => {
      const input = $.model.input
      return input === null ? $.model : $.evolve({ save: Save.Saving() }).run(
        SaveEdit.make({
          ownerId: $.props.ownerId,
          id: $.props.id,
          title: "",
          body: "",
          tags: [],
          createdAt: 0,
          baseRevision: 0,
          again: input
        })
      )
    },
    RequestedCheck: ($) => {
      const input = $.model.input
      return input === null
        ? $.model
        : $.evolve({ save: Save.Checking() }).run(CheckEdit.make({ ownerId: $.props.ownerId, operationId: input.operationId }))
    },
    SucceededSave: ($) => readingModel({ ...$.model, justSaved: true }),
    RejectedSave: ($, { code, input }) => $.evolve({ save: Save.Rejected({ code }), input }),
    UncertainSave: ($, { code, input }) => $.evolve({ save: Save.Uncertain(), input }),
    CheckedSave: ($, { dream }) =>
      dream === null ? $.evolve({ save: Save.Missing() }) : readingModel({ ...$.model, justSaved: true }),
    FailedCheck: ($) => $.evolve({ save: Save.Uncertain() }),
    ClickedBackToEdit: ($) => inFlight($.model.save) ? $.model : $.evolve({ save: null, input: null }),
    AttemptedLeave: ($, { attempt }) => $.evolve({ discardOpen: true, leaving: attempt }),
    ConfirmedDiscard: ($) => $.model.leaving === null ? readingModel($.model) :
      $.set(readingModel($.model)).run(Router.Retry.make({ attempt: $.model.leaving }).pipe(Command.asNoop)),
    CancelledDiscard: ($) => $.evolve({ discardOpen: false, leaving: null }),
    ClickedRetryLoad: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
    ClickedTrash: ($) => ($.model.mode._tag === "Reading" && !$.model.trashing ? $.evolve({ trashOpen: true }) : $.model),
    ConfirmedTrash: ($) =>
      $.model.trashing
        ? $.model
        : $.evolve({ trashOpen: false, trashing: true, trashFailed: false }).run(
            TrashDream.make({ ownerId: $.props.ownerId, id: $.props.id })
          ),
    // Gone from the journal: back to the Logbook.
    Trashed: ($) => $.set({ ...readingModel($.model), trashFailed: false }).run(Navigation.Logbook.push().pipe(Command.asNoop)),
    TrashFailed: ($) => $.evolve({ trashing: false, trashFailed: true }),
    CancelledTrash: ($) => $.evolve({ trashOpen: false })
  },
  subscriptions: ({ model, queries }) => [
    model.mode._tag === "Editing" && !inFlight(model.save) && dirty(model, current(queries.dream)) &&
      Router.blocked("edit", (attempt) => DreamPageMessage.AttemptedLeave({ attempt }))
  ],
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Dream")],
  view: (h, model) =>
    h.div.class("page page-dream").children(
      h.header.class("page-head").children(
        h.a.class("back-link").attr("href", AppRoute.Logbook.href()).children(Icon(h, ArrowLeft), "Logbook")
      ),
      h.div.class("page-body").children(
        AsyncResult.match(h.queries.dream, {
          onInitial: () =>
            h.div.class("skeleton").attr("role", "status").attr("aria-label", "Opening the dream").children(
              h.div.class("skeleton-line is-lg"),
              h.div.class("skeleton-line"),
              h.div.class("skeleton-line")
            ),
          onFailure: (failure) =>
            h.div.class("empty").children(
              h.h2.class("empty-title").children(
                Option.exists(AsyncResult.error(failure), (error) => error._tag === "somna/journal/NotFound")
                  ? "This dream isn't on this phone"
                  : "Couldn't open this dream"
              ),
              h.p.class("empty-text").children(failureText(failure, "It may have been kept on another device.")),
              Button(h, { variant: "primary", onPress: DreamPageMessage.ClickedRetryLoad() }).children("Try again")
            ),
          onSuccess: ({ value: dream }) =>
            model.mode._tag === "Editing"
                ? editor(h, model, dream, h.reads.preferences.prefs.pins, h.props.ownerId)
                : reading(h, model, dream, h.props.ownerId)
        })
      )
    )
}).pipe(
  Component.provide(Layer.mergeAll(SaveEdit.layer, CheckEdit.layer, TrashDream.layer).pipe(Layer.provide(Journal.layer)))
)

const reading = (h: Html.H<typeof DreamPageMessage.Type>, model: DreamPageModel, dream: Dream, ownerId: string) => {
  const { title, body } = parseDream(dream.text)
  const text = paragraphs(title === "" ? dream.text : body)
  const edited = new Date(dream.createdAt).toDateString() === new Date(dream.updatedAt).toDateString()
    ? formatTime(dream.updatedAt)
    : formatStamp(dream.updatedAt)
  return h.article.class("reading").children(
    h.p.class("eyebrow").children(
      formatStamp(dream.createdAt),
      dream.revision > 1 ? ` · edited ${edited}` : ""
    ),
    (title !== "" || text.length === 0) && h.h1.class("reading-title").children(
      title || (dream.voice ? "Voice entry" : dream.tags.length > 0 ? "Tags only" : "Suggestions expired")
    ),
    text.length > 0 && h.div.class("reading-text").children(text.map((part) => h.p.children(part))),
    dream.voice && h.section.class("vr-section vr-journal").children(
      dream.voice.transcript && h.h2.class("vr-label").children("Transcript"),
      dream.voice.transcript && h.p.class("vr-words").children(dream.voice.transcript),
      dream.voice.tone && h.h2.class("vr-label").children("Vocal tone"),
      dream.voice.tone && h.p.children(dream.voice.tone),
      h.p.class("vr-note").children(dream.voice.localOnly
        ? "Cloud copy expired. These suggestions are private to this device."
        : (dream.voice.scope === "cloud" ? "Cloud copy expires " : "Suggestions expire everywhere ") +
          new Date(dream.voice.expiresAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "long" }) +
          (dream.voice.scope === "cloud" ? ". This device keeps a private copy." : "."))
    ),
    dream.tags.length > 0 && h.div.class("entry-tags").children(dream.tags.map((tag) => h.span.class("mn-tag").children(tag))),
    model.justSaved && h.p.class("status-row").attr("role", "status").children(h.span.class("dot"), "Saved on this device"),
    h.div.class("reading-actions").children(
      Button(h, { variant: "tonal", onPress: DreamPageMessage.ClickedEdit() })
        .children(Icon(h, Pencil), dream.voice ? "Edit notes and tags" : "Edit"),
      Button(h, {
        variant: "quiet",
        disabled: model.trashing,
        onPress: DreamPageMessage.ClickedTrash()
      }).children(Icon(h, Trash2), model.trashing ? "Moving…" : "Move to Recently Deleted")
    ),
    model.trashFailed && Notice(h, {
      tone: "error",
      alert: true,
      children: ["Couldn't move this dream. Check the Logbook and try again."]
    }),
    Questions(h, { key: "questions:" + dream.id, props: { ownerId, dream } }),
    Versions(h, { key: dream.id, props: { ownerId, id: dream.id } }),
    Sheet(h, {
      open: model.trashOpen,
      title: "Move to Recently Deleted?",
      description: "It leaves your Logbook now and stays in Recently Deleted for 30 days, where you can restore it or delete it permanently.",
      onRequestClose: () => DreamPageMessage.CancelledTrash(),
      children: [
        dream.voice && !dream.voice.localOnly && h.p.class("settings-help").children("The deadline for any approved suggestions stays the same."),
        h.div.class("composer-actions").children(
          Button(h, { variant: "tonal", class: "mn-wide", onPress: DreamPageMessage.CancelledTrash() }).children("Keep this dream"),
          Button(h, { variant: "danger", class: "mn-wide", onPress: DreamPageMessage.ConfirmedTrash() }).children("Move to Recently Deleted")
        )
      ]
    })
  )
}

const saveNote = (h: Html.H<typeof DreamPageMessage.Type>, save: typeof Save.Type) => {
  if (save._tag === "Rejected") {
    return Notice(h, {
      tone: "error",
      alert: true,
      children: [describeCode(save.code)]
    })
  }
  if (save._tag === "Missing") {
    return Notice(h, { tone: "error", alert: true, children: ["This change didn't reach the journal. Your words are still here."] })
  }
  if (save._tag === "Uncertain") {
    return Notice(h, {
      tone: "offline",
      children: ["No confirmation yet. Check this save before trying again. Checking won't create a second entry."]
    })
  }
  return Notice(h, {
    tone: "info",
    children: [Spinner(h), save._tag === "Checking" ? "Still checking this save…" : "Saving on this device…"]
  })
}

const editor = (
  h: Html.H<typeof DreamPageMessage.Type>,
  model: DreamPageModel,
  dream: Dream,
  pins: ReadonlyArray<string>, ownerId: string
) => {
  const save = model.save
  const locked = inFlight(save)
  const changed = dirty(model, dream)
  const ready = canSave(model.title, model.body, model.tags)
  const retryable = save !== null && (save._tag === "Rejected" || save._tag === "Missing")
  return h.form.class("editor").on("submit", DreamPageMessage.RequestedSave()).children(
    TextField(h, {
      key: "title",
      label: "Title",
      value: model.title,
      error: model.title.length > MAX_TITLE ? `Use up to ${MAX_TITLE} characters for the title.` : null,
      autocomplete: "off",
      maxlength: MAX_TITLE,
      disabled: locked,
      onUpdate: (title) => DreamPageMessage.UpdatedTitle({ title })
    }),
    TextArea(h, {
      key: "body",
      label: "Dream",
      value: model.body,
      error: composeDream(model.title, model.body).length > DREAM_LIMITS.textMaxLength
        ? "The title and dream together are too long to keep."
        : null,
      rows: 8,
      disabled: locked,
      onUpdate: (body) => DreamPageMessage.UpdatedBody({ body })
    }),
    TagPicker(h, {
      key: "tags",
      props: { ownerId, selected: model.tags, pins, label: "Tags" },
      onEmit: { Stop: () => undefined, Toggled: ({ value }) => DreamPageMessage.ToggledTags({ value }) }
    }),
    save !== null && h.div.class("save-note").children(
      saveNote(h, save),
      h.div.class("composer-actions").children(
        retryable &&
          Button(h, { variant: "ghost", onPress: DreamPageMessage.ClickedBackToEdit() }).children("Back to your words"),
        retryable && Button(h, { variant: "primary", onPress: DreamPageMessage.RequestedRetry() }).children("Retry this save"),
        save._tag === "Uncertain" &&
          Button(h, { variant: "primary", onPress: DreamPageMessage.RequestedCheck() }).children("Check this save")
      )
    ),
    h.div.class("composer-actions").children(
      Button(h, { variant: "ghost", disabled: locked, onPress: DreamPageMessage.ClickedCancel() }).children("Cancel"),
      Button(h, {
        type: "submit",
        variant: "primary",
        size: "lg",
        disabled: locked || !changed || !ready,
        focusableWhenDisabled: true
      }).children(Icon(h, Check), "Save changes")
    ),
    Sheet(h, {
      open: model.discardOpen,
      title: "Discard your changes?",
      description: "The dream stays as it was last saved on this device.",
      onRequestClose: () => DreamPageMessage.CancelledDiscard(),
      children: [
        h.div.class("composer-actions").children(
          Button(h, { variant: "tonal", class: "mn-wide", onPress: DreamPageMessage.CancelledDiscard() }).children("Keep editing"),
          Button(h, { variant: "danger", class: "mn-wide", onPress: DreamPageMessage.ConfirmedDiscard() }).children("Discard")
        )
      ]
    })
  )
}
