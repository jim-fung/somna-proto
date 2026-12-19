import { mergeTags } from "../../../../packages/domain/src/dream.ts"
import { ArrowLeft, Check, Pencil, Trash2 } from "lucide"
import { Effect, Layer, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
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
import { Reflection } from "../notes/Reflection.ts"
import { Mythologies } from "../myths/Mythologies.ts"
import { canKeep, KeepWords } from "../privacy/KeepWords.ts"

/** The optional section the Logbook asks to open on arrival. */
const DreamSection = Schema.Literals(["reflection", "mythology"])
type DreamPageSection = typeof DreamSection.Type

const editBody = Html.ref("DreamBody", "textarea")
const readArticle = Html.ref("DreamArticle", "article")
const focusReading = () => HtmlCommand.focus(readArticle, () => Component.noop)
const Navigation = Router.navigable(AppRoute)

const Mode = UiSchema.TaggedEnum({ Reading: {}, Editing: {}, Comparing: {} })

/** Title, dream and tags as a person edits them. */
const Draft = Schema.Struct({ title: Schema.String, body: Schema.String, tags: Schema.Array(Schema.String) })
type Draft = typeof Draft.Type

/**
 * The version an edit started from: its revision, title, dream and tags.
 * It is frozen when editing begins, so a change arriving from another device
 * is told apart from the person's own, and nothing is ever saved over it
 * without the person seeing it first.
 */
const Base = Schema.Struct({ revision: Schema.Number, title: Schema.String, body: Schema.String, tags: Schema.Array(Schema.String) })
type Base = typeof Base.Type

/** Where an edit stands. Only a committed revision is ever called saved. */
const Save = UiSchema.TaggedEnum({
  Saving: {},
  Uncertain: {},
  Checking: {},
  Missing: {},
  Rejected: { code: JournalCode }
})

export const DreamPageMessage = UiSchema.TaggedEnum({
  ToggleSize: {},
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
  ClickedCompare: {},
  ClickedReviewNewest: {},
  UpdatedCombineTitle: { title: Schema.String },
  UpdatedCombineBody: { body: Schema.String },
  ToggledCombineTags: { value: Schema.Array(Schema.String) },
  ClickedKeepEditing: {},
  ClickedKeepSaved: {},
  ClickedSaveMine: {},
  ClickedSaveCombined: {},
  AttemptedLeave: { attempt: Router.Attempt },
  ConfirmedDiscard: {},
  CancelledDiscard: {},
  ClickedRetryLoad: {},
  ClickedTrash: {},
  ConfirmedTrash: {},
  CancelledTrash: {},
  Trashed: {},
  TrashFailed: {},
  /** The self-reflection entry asked for World Mythologies. */
  OpenedMythologies: {}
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
  enlarged: Schema.Boolean,
  mode: Mode,
  title: Schema.String,
  body: Schema.String,
  tags: Schema.Array(Schema.String),
  /** Frozen when editing began; null while reading. */
  base: Schema.NullOr(Base),
  /** The person's changes to the combined version. Null while it still follows the automatic combination. */
  combine: Schema.NullOr(Draft),
  /** The saved version used for the last comparison. */
  reviewed: Schema.NullOr(Base),
  rejectedAt: Schema.Number,
  save: Schema.NullOr(Save),
  input: Schema.NullOr(SaveInput),
  discardOpen: Schema.Boolean,
  leaving: Schema.NullOr(Router.Attempt),
  attempt: Schema.Number,
  justSaved: Schema.Boolean,
  trashOpen: Schema.Boolean,
  trashing: Schema.Boolean,
  trashFailed: Schema.Boolean,
  /** How many times the reflection asked for World Mythologies. */
  called: Schema.Number
})
type DreamPageModel = typeof DreamPageModel.Type

const current = (result: AsyncResult.AsyncResult<Dream, unknown>): Dream | null =>
  AsyncResult.isSuccess(result) ? result.value : null

const sameTags = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((tag, i) => tag === b[i])

const differs = (a: Draft, b: Draft): boolean =>
  a.title !== b.title || a.body !== b.body || !sameTags(a.tags, b.tags)

const draftOf = (model: DreamPageModel): Draft => ({ title: model.title, body: model.body, tags: model.tags })

const draftOfDream = (dream: Dream): Draft => {
  const { title, body } = parseDream(dream.text)
  return { title, body, tags: [...dream.tags] }
}

const canSave = (title: string, body: string, tags: ReadonlyArray<string>): boolean =>
  (title.trim() !== "" || body.trim() !== "" || tags.length > 0) &&
  composeDream(title, body).length <= DREAM_LIMITS.textMaxLength &&
  title.length <= MAX_TITLE && tags.length <= DREAM_LIMITS.maxTags

const inFlight = (save: typeof Save.Type | null): boolean =>
  save !== null && (save._tag === "Saving" || save._tag === "Uncertain" || save._tag === "Checking")

/** Keep independent fields. Show both readings of a disputed field in
 * the editable combination so neither version is silently discarded. */
const combineVersions = (base: Draft, mine: Draft, saved: Draft): Draft => {
  const title = saved.title === base.title ? mine.title : saved.title
  const body = saved.body === base.body ? mine.body : saved.body
  const otherTitle = mine.title !== base.title && mine.title !== title ? mine.title.trim() : ""
  const otherBody = mine.body !== base.body && mine.body !== body ? mine.body.trim() : ""
  return {
    title,
    body: [body, otherTitle, otherBody].filter(Boolean).join("\n\n"),
    tags: mergeTags(base.tags, saved.tags, mine.tags)
  }
}
/** What the save needs. A retry passes its own intent and base unchanged. */
const saveArgs = (
  ownerId: string,
  id: string,
  draft: Draft,
  createdAt: number,
  baseRevision: number,
  again: SaveInput | null
) => ({
  ownerId,
  id,
  title: draft.title.trim(),
  body: draft.body.trim(),
  tags: normalizeTags(draft.tags),
  createdAt,
  baseRevision,
  again
})

const blank: DreamPageModel = {
  enlarged: false,
  mode: Mode.Reading(),
  title: "",
  body: "",
  tags: [],
  base: null,
  combine: null,
  reviewed: null,
  rejectedAt: 0,
  save: null,
  input: null,
  discardOpen: false,
  leaving: null,
  attempt: 0,
  justSaved: false,
  trashOpen: false,
  trashing: false,
  trashFailed: false,
  called: 0
}

/** Back to reading the committed dream, with nothing of the draft left. */
const readingModel = (model: DreamPageModel): DreamPageModel => ({ ...blank, enlarged: model.enlarged, attempt: model.attempt, justSaved: model.justSaved })

/** Whether the person's words differ from the version editing began with. */
const dirty = (model: DreamPageModel): boolean =>
  model.base !== null && (differs(draftOf(model), model.base) || model.combine !== null)

const comparing = (model: DreamPageModel, dream: Dream): DreamPageModel => {
  const reviewed = { ...draftOfDream(dream), revision: dream.revision }
  return {
    ...model,
    mode: Mode.Comparing(),
    combine: model.combine && model.reviewed ? combineVersions(model.reviewed, model.combine, reviewed) : null,
    reviewed,
    rejectedAt: 0,
    save: null,
    input: null,
    discardOpen: false
  }
}

const editCombine = (model: DreamPageModel, dream: Dream | null, change: (draft: Draft) => Draft): DreamPageModel => {
  if (!model.base || !dream || model.mode._tag !== "Comparing" || inFlight(model.save) ||
      dream.revision !== model.reviewed?.revision || model.rejectedAt) return model
  const draft = model.combine ?? combineVersions(model.base, draftOf(model), model.reviewed)
  return { ...model, combine: change(draft), save: null, input: null }
}

/**
 * Read one dream, or reopen and edit it. The original capture time stays;
 * a committed revision is the only thing called saved.
 */
export const DreamPage = Html.component({
  name: "DreamPage",
  props: Schema.Struct({
    ownerId: Schema.String, id: Schema.String, theme: Theme,
    /** The optional section to open on arrival, as the Logbook asked for it. Ordinary links leave both collapsed. */
    section: Schema.NullOr(DreamSection)
  }),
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
    ToggleSize: $ => $.evolve({ enlarged: !$.model.enlarged }),
    // Editing begins from the version on screen. Its revision, title, dream and tags are kept as the base.
    ClickedEdit: ($) => {
      const dream = current($.queries.dream)
      if (dream === null || inFlight($.model.save)) return $.model
      const { title, body } = parseDream(dream.text)
      return $.set({
        ...$.model,
        mode: Mode.Editing(),
        title,
        body,
        tags: [...dream.tags],
        base: { revision: dream.revision, title, body, tags: [...dream.tags] },
        combine: null,
        reviewed: null,
        rejectedAt: 0,
        save: null,
        input: null,
        discardOpen: false,
        justSaved: false
      }).run(HtmlCommand.focus(editBody, () => Component.noop))
    },
    ClickedCancel: ($) => (dirty($.model) ? $.evolve({ discardOpen: true }) : $.set(readingModel($.model)).run(focusReading())),
    // A new edit starts a new intent from a save that certainly did not commit.
    UpdatedTitle: ($, { title }) => (inFlight($.model.save) ? $.model : { ...$.model, title, save: null, input: null }),
    UpdatedBody: ($, { body }) => (inFlight($.model.save) ? $.model : { ...$.model, body, save: null, input: null }),
    ToggledTags: ($, { value }) => (inFlight($.model.save) ? $.model : { ...$.model, tags: value, save: null, input: null }),
    RequestedSave: ($) => {
      const dream = current($.queries.dream)
      const base = $.model.base
      if (dream === null || base === null || $.model.mode._tag !== "Editing" || inFlight($.model.save)) return $.model
      if (!dirty($.model) || !canSave($.model.title, $.model.body, $.model.tags)) return $.model
      // Changed on another device since editing began: nothing is sent. The versions are compared first.
      if (dream.revision !== base.revision) return comparing($.model, dream)
      // The base revision goes with the save, so the journal itself refuses to write over a change it has not shown.
      return $.evolve({ save: Save.Saving(), input: null }).run(
        SaveEdit.make(saveArgs($.props.ownerId, $.props.id, draftOf($.model), dream.createdAt, base.revision, null))
      )
    },
    RequestedRetry: ($) => {
      const input = $.model.input
      return input === null
        ? $.model
        : $.evolve({ save: Save.Saving() }).run(SaveEdit.make(saveArgs($.props.ownerId, $.props.id, { title: "", body: "", tags: [] }, 0, 0, input)))
    },
    RequestedCheck: ($) => {
      const input = $.model.input
      return input === null
        ? $.model
        : $.evolve({ save: Save.Checking() }).run(CheckEdit.make({ ownerId: $.props.ownerId, operationId: input.operationId }))
    },
    SucceededSave: ($) => $.set(readingModel({ ...$.model, justSaved: true })).run(focusReading()),
    RejectedSave: ($, { code, input }) => {
      if (code !== "conflict") return $.evolve({ save: Save.Rejected({ code }), input })
      // Wait for a version newer than the rejected save, including a rejected combination.
      return {
        ...$.model, mode: Mode.Comparing(), rejectedAt: input.baseRevision,
        save: null, input: null, attempt: $.model.attempt + 1
      }
    },
    UncertainSave: ($, { code, input }) => $.evolve({ save: Save.Uncertain(), input }),
    CheckedSave: ($, { dream }) =>
      dream === null ? $.evolve({ save: Save.Missing() }) : readingModel({ ...$.model, justSaved: true }),
    FailedCheck: ($) => $.evolve({ save: Save.Uncertain() }),
    ClickedBackToEdit: ($) => inFlight($.model.save) ? $.model : $.evolve({ save: null, input: null }),
    // The saved dream changed while editing. The person chooses to compare now instead of on save.
    ClickedCompare: ($) => {
      const dream = current($.queries.dream)
      const base = $.model.base
      return dream === null || base === null || inFlight($.model.save) ? $.model : comparing($.model, dream)
    },
    ClickedReviewNewest: ($) => {
      const dream = current($.queries.dream)
      return !dream || dream.revision <= $.model.rejectedAt || inFlight($.model.save) ? $.model : comparing($.model, dream)
    },
    // The combination starts from the automatic one and is then the person's.
    UpdatedCombineTitle: ($, { title }) => editCombine($.model, current($.queries.dream), (draft) => ({ ...draft, title })),
    UpdatedCombineBody: ($, { body }) => editCombine($.model, current($.queries.dream), (draft) => ({ ...draft, body })),
    ToggledCombineTags: ($, { value }) => editCombine($.model, current($.queries.dream), (draft) => ({ ...draft, tags: value })),
    ClickedKeepEditing: ($) => {
      const model = $.model
      if (inFlight(model.save) || model.rejectedAt) return model
      return {
        ...model, ...model.combine, mode: Mode.Editing(),
        base: model.combine ? model.reviewed : model.base,
        combine: null, reviewed: null, input: null, save: null
      }
    },
    ClickedKeepSaved: ($) => inFlight($.model.save) ? $.model : readingModel($.model),
    ClickedSaveMine: ($) => {
      const dream = current($.queries.dream)
      const model = $.model
      if (!dream || !model.base || model.rejectedAt || inFlight(model.save) || dream.revision !== model.reviewed?.revision) return model
      const mine = { ...draftOf(model), tags: mergeTags(model.base.tags, dream.tags, model.tags) }
      if (!canSave(mine.title, mine.body, mine.tags)) return model
      return $.evolve({ save: Save.Saving(), input: null }).run(
        SaveEdit.make(saveArgs($.props.ownerId, $.props.id, mine, dream.createdAt, dream.revision, null))
      )
    },
    ClickedSaveCombined: ($) => {
      const dream = current($.queries.dream)
      const model = $.model
      if (!dream || !model.base || model.rejectedAt || inFlight(model.save) || dream.revision !== model.reviewed?.revision) return model
      const draft = model.combine ?? combineVersions(model.base, draftOf(model), model.reviewed)
      if (!canSave(draft.title, draft.body, draft.tags)) return model
      return $.evolve({ save: Save.Saving(), input: null }).run(
        SaveEdit.make(saveArgs($.props.ownerId, $.props.id, draft, dream.createdAt, dream.revision, null))
      )
    },
    AttemptedLeave: ($, { attempt }) => $.evolve({ discardOpen: true, leaving: attempt }),
    ConfirmedDiscard: ($) => $.model.leaving === null ? $.set(readingModel($.model)).run(focusReading()) :
      $.set(readingModel($.model)).run(Router.Retry.make({ attempt: $.model.leaving }).pipe(Command.asNoop)),
    CancelledDiscard: ($) => {
      const next = $.evolve({ discardOpen: false, leaving: null })
      return $.model.mode._tag === "Editing" ? next.run(HtmlCommand.focus(editBody, () => Component.noop)) : next
    },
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
    CancelledTrash: ($) => $.evolve({ trashOpen: false }),
    // The new count re-fires World Mythologies' arrival subscription: the section opens and scrolls.
    OpenedMythologies: ($) => $.evolve({ called: (called) => called + 1 })
  },
  // While the person's words differ from the version editing began with, leaving needs a decision.
  subscriptions: ({ model }) => [
    model.mode._tag !== "Reading" && !inFlight(model.save) && dirty(model) &&
      Router.blocked("edit", (attempt) => DreamPageMessage.AttemptedLeave({ attempt }))
  ],
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Dream")],
  view: (h, model) =>
    h.div.class("page page-dream", model.enlarged && "is-enlarged").children(
      h.header.class("page-head").children(
        h.a.class("back-link").attr("href", AppRoute.Logbook.href()).children(Icon(h, ArrowLeft), "Logbook")
      ),
      h.div.class("reading-size").children(
        h.button.class("mn-btn mn-btn-tonal mn-btn-sm").attrs({
          type: "button", "aria-pressed": model.enlarged ? "true" : "false"
        }).on("click", DreamPageMessage.ToggleSize()).children(model.enlarged ? "Regular text" : "Enlarge text")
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
                : model.mode._tag === "Comparing" && model.base !== null
                  ? comparison(h, model, dream, model.base, h.reads.preferences.prefs.pins, h.props.ownerId)
                  : reading(h, model, dream, h.props.ownerId, h.props.section, h.props.theme)
        })
      ),
      model.mode._tag !== "Reading" && Sheet(h, {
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
}).pipe(
  Component.provide(Layer.mergeAll(SaveEdit.layer, CheckEdit.layer, TrashDream.layer).pipe(Layer.provide(Journal.layer)))
)

const reading = (
  h: Html.H<typeof DreamPageMessage.Type>, model: DreamPageModel, dream: Dream, ownerId: string, section: DreamPageSection | null,
  theme: Theme
) => {
  const { title, body } = parseDream(dream.text)
  const text = paragraphs(title === "" ? dream.text : body)
  const edited = new Date(dream.createdAt).toDateString() === new Date(dream.updatedAt).toDateString()
    ? formatTime(dream.updatedAt)
    : formatStamp(dream.updatedAt)
  return h.article.ref(readArticle).class("reading").attrs({
    tabindex: "-1", "aria-label": model.justSaved ? "Saved dream" : "Dream entry"
  }).children(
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
    // Explicit, edited preservation of an approved transcript; never an automatic conversion.
    canKeep(dream) && KeepWords(h, { key: "keep:" + dream.id + ":" + dream.voice?.approvedAt, props: { ownerId, dream } }),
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
    // Two optional ways to explore this dream, side by side in the same form.
    // Each opens on arrival only when the Logbook asked for it; both write beside the dream, never the dream.
    h.p.class("eyebrow").children("Explore this dream · Optional"),
    Reflection(h, {
      key: "reflection:" + ownerId + ":" + dream.id + ":" + (section === "reflection"),
      props: { ownerId, dreamId: dream.id, openAt: section === "reflection", theme },
      onEmit: { OpenedMythologies: () => DreamPageMessage.OpenedMythologies() }
    }),
    Mythologies(h, {
      key: "myths:" + ownerId + ":" + dream.id + ":" + (section === "mythology"),
      props: { ownerId, dreamId: dream.id, dreamText: dream.text, dreamTags: dream.tags, openAt: section === "mythology", theme, called: model.called === 0 ? "" : String(model.called) }
    }),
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
  const changed = dirty(model)
  const ready = canSave(model.title, model.body, model.tags)
  const retryable = save !== null && (save._tag === "Rejected" || save._tag === "Missing")
  // Changed on another device since editing began. Saving now leads to the comparison, never over it.
  const moved = model.base !== null && dream.revision !== model.base.revision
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
      textareaRef: editBody,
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
    moved && !locked && Notice(h, {
      tone: "offline",
      children: [
        "Another device saved changes. Your draft is still here.",
        Button(h, { size: "sm", variant: "quiet", onPress: DreamPageMessage.ClickedCompare() }).children("Compare versions")
      ]
    }),
    save !== null && h.div.class("save-note").children(
      saveNote(h, save),
      h.div.class("composer-actions").children(
        retryable &&
          Button(h, { variant: "ghost", onPress: DreamPageMessage.ClickedBackToEdit() }).children("Back to your words"),
        retryable && !moved && Button(h, { variant: "primary", onPress: DreamPageMessage.RequestedRetry() }).children("Retry this save"),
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
    )
  )
}

/** One version's words and tags, as they stand. */
const versionWords = (h: Html.H<typeof DreamPageMessage.Type>, draft: Draft) => {
  const text = paragraphs(draft.body)
  return h.div.class("version-words").children(
    draft.title !== "" && h.p.class("version-heading").children(draft.title),
    text.length === 0 && draft.title === ""
      && h.p.class("settings-help").children(draft.tags.length === 0 ? "Empty" : "No words, tags only"),
    text.length > 0 && h.div.class("reading-text").children(text.map((part) => h.p.children(part))),
    draft.tags.length > 0 && h.div.class("entry-tags").children(draft.tags.map((tag) => h.span.class("mn-tag").children(tag)))
  )
}

/**
 * Both versions once the saved dream changed on another device: the newer
 * saved one, the person's own, and a combination they can change. A tag
 * added on either side is kept and one removed on either side stays removed.
 * Saving waits until the version shown is the one that was reviewed.
 */
const comparison = (
  h: Html.H<typeof DreamPageMessage.Type>,
  model: DreamPageModel,
  dream: Dream,
  base: Base,
  pins: ReadonlyArray<string>,
  ownerId: string
) => {
  const save = model.save
  const locked = inFlight(save)
  const mine = draftOf(model)
  const saved = draftOfDream(dream)
  // The journal refused a save, but the newer version has not been read yet.
  const waiting = dream.revision <= model.rejectedAt
  // It changed again since the version on screen was reviewed.
  const moved = !waiting && (model.rejectedAt > 0 || dream.revision !== model.reviewed?.revision)
  const held = locked || waiting || moved
  const automatic = combineVersions(base, mine, saved)
  const combined = model.combine ?? automatic
  const retryable = save !== null && (save._tag === "Rejected" || save._tag === "Missing")
  return h.div.class("comparison").children(
    waiting
      ? Notice(h, { tone: "info", children: [Spinner(h), "Reading the newer version of this dream…"] })
      : moved
        ? Notice(h, {
            tone: "error",
            alert: true,
            children: [
              "The saved dream changed again. Review the latest version before saving.",
              Button(h, { size: "sm", variant: "quiet", disabled: locked, onPress: DreamPageMessage.ClickedReviewNewest() }).children("Review the newest version")
            ]
          })
        : Notice(h, {
            tone: "offline",
            children: ["Another device saved changes. Compare both versions before choosing which words to keep."]
          }),
    h.section.class("settings-group").attr("aria-label", "The saved version").children(
      h.h2.class("settings-title").children("The saved version"),
      h.p.class("settings-help").children(`${formatStamp(dream.updatedAt)} · revision ${dream.revision}`),
      versionWords(h, saved)
    ),
    h.section.class("settings-group").attr("aria-label", "Your version").children(
      h.h2.class("settings-title").children("Your version"),
      versionWords(h, mine),
      h.p.class("settings-help").children("Using your words keeps independent tag changes from both devices."),
      h.div.class("composer-actions").children(
        Button(h, { variant: "ghost", disabled: locked || waiting || moved, onPress: DreamPageMessage.ClickedKeepSaved() })
          .children("Discard my version"),
        Button(h, {
          variant: "tonal",
          disabled: held || !canSave(mine.title, mine.body, automatic.tags),
          onPress: DreamPageMessage.ClickedSaveMine()
        }).children("Use my words")
      )
    ),
    h.section.class("settings-group").attr("aria-label", "Combined version").children(
      h.h2.class("settings-title").children("Combined version"),
      h.p.class("settings-help").children("Check the combined words before saving. Tags added on either device are included and removed tags stay removed."),
      TextField(h, {
        key: "combine-title",
        label: "Title",
        value: combined.title,
        error: combined.title.length > MAX_TITLE ? `Use up to ${MAX_TITLE} characters for the title.` : null,
        autocomplete: "off",
        maxlength: MAX_TITLE,
        disabled: held,
        onUpdate: (title) => DreamPageMessage.UpdatedCombineTitle({ title })
      }),
      TextArea(h, {
        key: "combine-body",
        label: "Dream",
        value: combined.body,
        error: composeDream(combined.title, combined.body).length > DREAM_LIMITS.textMaxLength
          ? "The title and dream together are too long to keep."
          : null,
        rows: 8,
        disabled: held,
        onUpdate: (body) => DreamPageMessage.UpdatedCombineBody({ body })
      }),
      combined.tags.length > DREAM_LIMITS.maxTags && Notice(h, {
        tone: "error", alert: true,
        children: [`Remove tags until there are at most ${DREAM_LIMITS.maxTags} to save this combination.`]
      }),
      !held && TagPicker(h, {
        key: "combine-tags",
        props: { ownerId, selected: combined.tags, pins, label: "Tags" },
        onEmit: { Stop: () => undefined, Toggled: ({ value }) => DreamPageMessage.ToggledCombineTags({ value }) }
      }),
      save !== null && h.div.class("save-note").children(
        saveNote(h, save),
        h.div.class("composer-actions").children(
          retryable &&
            Button(h, { variant: "ghost", onPress: DreamPageMessage.ClickedBackToEdit() }).children("Back to editing"),
          retryable && !moved && Button(h, { variant: "primary", onPress: DreamPageMessage.RequestedRetry() }).children("Retry this save"),
          save._tag === "Uncertain" &&
            Button(h, { variant: "primary", onPress: DreamPageMessage.RequestedCheck() }).children("Check this save")
        )
      ),
      h.div.class("composer-actions").children(
        Button(h, { variant: "ghost", disabled: held, onPress: DreamPageMessage.ClickedKeepEditing() }).children("Keep editing"),
        Button(h, {
          variant: "primary",
          size: "lg",
          disabled: held || !canSave(combined.title, combined.body, combined.tags),
          focusableWhenDisabled: true,
          onPress: DreamPageMessage.ClickedSaveCombined()
        }).children(Icon(h, Check), "Save combined")
      )
    )
  )
}
