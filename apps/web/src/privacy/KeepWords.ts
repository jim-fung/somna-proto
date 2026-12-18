import { Check } from "lucide"
import { Effect, Layer, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Notice, Sheet, TextArea } from "../../../../packages/ui/src/index.ts"
import { DREAM_LIMITS, Dream, JournalTag, SaveInput } from "../domain/Dream.ts"
import { Journal, JournalCode, certainlyNotCommitted, describeCode } from "../journal/Journal.ts"
import { AppRoute } from "../routes.ts"

/**
 * Keeping approved wording as journal text, after review. The approval itself
 * stays read-only and keeps its expiry; what is kept is a version the person
 * deliberately edited and confirmed, saved as ordinary journal text with the
 * dream's own notes. An unchanged suggestion is never converted, here or
 * anywhere, and a save is only ever made from the version on screen.
 */

/** The journal excludes expired approvals or marks the surviving copy local-only. */
export const canKeep = (dream: Dream): boolean =>
  dream.voice !== undefined && dream.voice.transcript.trim() !== "" && dream.voice.approvedAt !== undefined &&
  !dream.voice.localOnly

const Base = Schema.Struct({ revision: Schema.Number, text: Schema.String, transcript: Schema.String, approvedAt: Schema.Number, expiresAt: Schema.Number })

/** Where keeping stands. */
const Stage = UiSchema.TaggedEnum({
  Closed: {},
  Editing: {},
  Saving: {},
  Uncertain: {},
  Rejected: { code: JournalCode },
  Kept: { words: Schema.String }
})

const KeepWordsModel = Schema.Struct({
  stage: Stage,
  /** The person's version of the wording. */
  words: Schema.String,
  /** The saved dream and the approved wording, as they were when editing began. */
  base: Schema.NullOr(Base),
  input: Schema.NullOr(SaveInput),
  confirmOpen: Schema.Boolean
})

const KeepWordsMessage = UiSchema.TaggedEnum({
  ClickedEdit: {},
  UpdatedWords: { words: Schema.String },
  ClickedCancel: {},
  ClickedKeep: {},
  ConfirmedKeep: {},
  CancelledConfirm: {},
  SucceededKeep: { dream: Dream },
  RejectedKeep: { code: JournalCode, input: SaveInput },
  UncertainKeep: { code: JournalCode, input: SaveInput },
  ClickedCheck: {},
  CheckFailed: {},
  CheckedKeep: { dream: Schema.NullOr(Dream) },
  ClickedRetry: {}
})

const saveInput = (dream: Dream, base: typeof Base.Type, words: string): SaveInput => ({
  operationId: crypto.randomUUID(),
  id: dream.id,
  text: [base.text.trim(), words].filter(Boolean).join("\n\n"),
  tags: [...dream.tags],
  createdAt: dream.createdAt,
  baseRevision: base.revision,
  preserveApproval: { approvedAt: base.approvedAt, expiresAt: base.expiresAt }
})

class KeepWordsSave extends Command.Service<KeepWordsSave>()("somna/privacy/KeepWords", {
  args: { ownerId: Schema.String, dream: Dream, base: Base, words: Schema.String, again: Schema.NullOr(SaveInput) },
  success: KeepWordsMessage,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const journal = yield* Journal
    return ({ ownerId, dream, base, words, again }) => {
      // A retry repeats the first attempt exactly. A first attempt must still be eligible now.
      if (again === null && (dream.revision !== base.revision || !canKeep(dream))) {
        return Effect.succeed(KeepWordsMessage.RejectedKeep({ code: "conflict", input: saveInput(dream, base, words) }))
      }
      const input = again ?? saveInput(dream, base, words)
      return journal.save(ownerId, input).pipe(
        Effect.match({
          onSuccess: (saved) => KeepWordsMessage.SucceededKeep({ dream: saved }),
          onFailure: (error) =>
            certainlyNotCommitted(error.code)
              ? KeepWordsMessage.RejectedKeep({ code: error.code, input })
              : KeepWordsMessage.UncertainKeep({ code: error.code, input })
        })
      )
    }
  }))
}

class CheckKeep extends Command.Service<CheckKeep>()("somna/privacy/CheckKeep", {
  args: { ownerId: Schema.String, operationId: Schema.String },
  success: KeepWordsMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const journal = yield* Journal
    return ({ ownerId, operationId }) =>
      journal.lookup(ownerId, operationId).pipe(
        Effect.match({
          onSuccess: (dream) => KeepWordsMessage.CheckedKeep({ dream }),
          onFailure: () => KeepWordsMessage.CheckFailed()
        })
      )
  }))
}

const countWords = (words: string): number => (words.trim() === "" ? 0 : words.trim().split(/\s+/).length)

const closed = (): typeof KeepWordsModel.Type => ({ stage: Stage.Closed(), words: "", base: null, input: null, confirmOpen: false })

/** Whether the person changed the wording. Keeping an unchanged suggestion is never offered. */
const edited = (model: typeof KeepWordsModel.Type): boolean =>
  model.base !== null && model.words.trim() !== "" && model.words.trim() !== model.base.transcript.trim()

type H = Html.H<typeof KeepWordsMessage.Type>

const keptView = (h: H, model: typeof KeepWordsModel.Type, dream: Dream) => {
  const words = model.stage._tag === "Kept" ? model.stage.words : ""
  // Proof of the new text: it is shown only as read back from the saved dream.
  const present = words !== "" && dream.text.includes(words)
  return h.div.class("vr-tool").children(
    h.p.class("status-row").attr("role", "status").children(h.span.class("dot"), "Kept as journal text"),
    present
      ? h.div.children(
        h.p.class("vr-note").children(
          `${countWords(words)} words saved as your own journal text, with no expiry date. Your notes, tags and the approval are unchanged.`
        ),
        h.blockquote.class("reading-text").children(h.p.children(words))
      )
      : h.p.class("vr-note").children("The kept words have since been changed or removed from this dream."),
    h.p.class("settings-help").children(
      "A retention preview made before this is out of date. Retention previews your journal again before any change is applied."
    ),
    h.a.class("quiet-link").attr("href", AppRoute.Settings.href()).children("Open Retention settings")
  )
}

/**
 * Explicit preservation of a selected, eligible approved transcript. Nothing
 * is saved until the wording has been edited and then confirmed, and the
 * saved words are shown only once they have been read back.
 */
export const KeepWords = Html.component({
  name: "KeepWords",
  props: Schema.Struct({ ownerId: Schema.String, dream: Dream }),
  model: KeepWordsModel,
  message: KeepWordsMessage,
  restore: false
}).make({
  init: closed,
  update: {
    ClickedEdit: ($) => {
      const dream = $.props.dream
      if (!canKeep(dream) || dream.voice?.approvedAt === undefined) return $.model
      return {
        stage: Stage.Editing(),
        words: dream.voice?.transcript ?? "",
        base: { revision: dream.revision, text: dream.text, transcript: dream.voice.transcript, approvedAt: dream.voice.approvedAt, expiresAt: dream.voice.expiresAt },
        input: null,
        confirmOpen: false
      }
    },
    UpdatedWords: ($, { words }) => ({ ...$.model, words, stage: Stage.Editing(), input: null, confirmOpen: false }),
    ClickedCancel: ($) => closed(),
    ClickedKeep: ($) =>
      $.model.base === null || $.model.stage._tag !== "Editing" || !edited($.model) ? $.model : { ...$.model, confirmOpen: true },
    CancelledConfirm: ($) => ({ ...$.model, confirmOpen: false }),
    ConfirmedKeep: ($) => {
      const base = $.model.base
      if (base === null || $.model.stage._tag === "Saving" || !edited($.model)) return $.model
      return $.set({ ...$.model, stage: Stage.Saving(), confirmOpen: false }).run(
        KeepWordsSave.make({ ownerId: $.props.ownerId, dream: $.props.dream, base, words: $.model.words.trim(), again: null })
      )
    },
    // The saved words are kept only if they were read back from the committed dream.
    SucceededKeep: ($, { dream }) =>
      $.model.words.trim() !== "" && dream.text.includes($.model.words.trim())
        ? { ...$.model, stage: Stage.Kept({ words: $.model.words.trim() }), input: null, confirmOpen: false }
        : { ...$.model, stage: Stage.Editing(), input: null, confirmOpen: false },
    RejectedKeep: ($, { code, input }) => ({ ...$.model, stage: Stage.Rejected({ code }), input, confirmOpen: false }),
    UncertainKeep: ($, { input }) => ({ ...$.model, stage: Stage.Uncertain(), input, confirmOpen: false }),
    // An unconfirmed save is checked by its own id. Checking never saves a second time.
    ClickedCheck: ($) =>
      $.model.input === null || $.model.stage._tag !== "Uncertain"
        ? $.model
        : $.run(CheckKeep.make({ ownerId: $.props.ownerId, operationId: $.model.input.operationId })),
    CheckFailed: ($) => $.model,
    CheckedKeep: ($, { dream }) =>
      dream !== null && $.model.words.trim() !== "" && dream.text.includes($.model.words.trim())
        ? { ...$.model, stage: Stage.Kept({ words: $.model.words.trim() }), input: null }
        : { ...$.model, stage: Stage.Editing(), input: null },
    ClickedRetry: ($) => {
      const base = $.model.base
      const input = $.model.input
      if (base === null || input === null || $.model.stage._tag !== "Rejected" || !edited($.model)) return $.model
      return $.set({ ...$.model, stage: Stage.Saving() }).run(
        KeepWordsSave.make({ ownerId: $.props.ownerId, dream: $.props.dream, base, words: $.model.words.trim(), again: input })
      )
    }
  },
  view: (h, model) => {
    const dream = h.props.dream
    if (model.stage._tag === "Kept") return keptView(h, model, dream)
    if (model.stage._tag === "Closed") {
      return dream.voice?.transcript && canKeep(dream)
        ? h.div.class("vr-tool").children(
          h.p.class("vr-note").children(
            "These words are approved and expire ",
            new Date(dream.voice.expiresAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "long" }),
            ". To keep them without an expiry date, edit them and keep them as journal text."
          ),
          Button(h, { variant: "quiet", size: "sm", onPress: KeepWordsMessage.ClickedEdit() }).children(Icon(h, Check), "Keep these words")
        )
        : h.span.attr("hidden", "")
    }
    const base = model.base
    if (base === null) return h.span.attr("hidden", "")
    const words = model.words.trim()
    const changed = edited(model)
    const tooLong = (base.text.trim() === "" ? 0 : base.text.trim().length + 2) + words.length > DREAM_LIMITS.textMaxLength
    // Changed on another device, or the approval ran out, since editing began.
    const moved = dream.revision !== base.revision || !canKeep(dream) || dream.voice?.expiresAt !== base.expiresAt
    const ready = changed && !tooLong && !moved && words !== ""
    const locked = model.stage._tag === "Saving" || model.stage._tag === "Uncertain"
    return h.div.class("vr-tool").children(
      TextArea(h, {
        key: "keep-words",
        label: "Wording to keep",
        value: model.words,
        error: tooLong ? "Too long to keep together with this dream." : null,
        rows: 5,
        disabled: locked,
        maxlength: DREAM_LIMITS.textMaxLength,
        onUpdate: (value) => KeepWordsMessage.UpdatedWords({ words: value })
      }),
      h.p.class("vr-note").children(
        "Change the wording before keeping it. Your version is saved as ordinary journal text that you can edit or delete, after your notes. Your notes, tags and the approval stay, and the approval still expires."
      ),
      !changed && h.p.class("settings-help").children("Edit the wording first. An unchanged suggestion is not kept."),
      moved && h.div.children(
        Notice(h, {
          tone: "offline",
          children: ["This dream or its approval changed since you started. Your edited wording is still here. Review the dream and start again."]
        }),
        Button(h, { variant: "quiet", size: "sm", onPress: KeepWordsMessage.ClickedCancel() }).children("Close")
      ),
      model.stage._tag === "Rejected" && Notice(h, {
        tone: "error",
        alert: true,
        children: [model.stage.code === "conflict"
          ? "This dream changed since you started, so nothing was saved. Your edited wording is still here."
          : describeCode(model.stage.code)]
      }),
      model.stage._tag === "Uncertain" && Notice(h, {
        tone: "offline",
        children: ["No confirmation yet. Check this save before trying again. Checking won't save a second time."]
      }),
      h.div.class("vr-actions").children(
        Button(h, { variant: "quiet", size: "sm", disabled: locked, onPress: KeepWordsMessage.ClickedCancel() }).children("Cancel"),
        model.stage._tag === "Rejected" && !moved &&
          Button(h, { variant: "tonal", size: "sm", onPress: KeepWordsMessage.ClickedRetry() }).children("Try again"),
        model.stage._tag === "Uncertain" &&
          Button(h, { variant: "tonal", size: "sm", onPress: KeepWordsMessage.ClickedCheck() }).children("Check this save"),
        (model.stage._tag === "Editing") &&
          Button(h, { variant: "primary", size: "sm", disabled: !ready, onPress: KeepWordsMessage.ClickedKeep() }).children("Keep as journal text")
      ),
      Sheet(h, {
        open: model.confirmOpen && ready,
        title: "Keep as journal text?",
        description: `Your edited wording (${countWords(words)} words) is saved with this dream as your own journal text, with no expiry date. The original approval still expires. You can edit or remove your new journal text later.`,
        onRequestClose: () => KeepWordsMessage.CancelledConfirm(),
        children: [
          h.div.class("composer-actions").children(
            Button(h, { variant: "tonal", class: "mn-wide", onPress: KeepWordsMessage.CancelledConfirm() }).children("Cancel"),
            Button(h, { variant: "primary", class: "mn-wide", onPress: KeepWordsMessage.ConfirmedKeep() }).children("Confirm and keep")
          )
        ]
      })
    )
  }
}).pipe(Component.provide(Layer.mergeAll(KeepWordsSave.layer, CheckKeep.layer).pipe(Layer.provide(Journal.layer))))
