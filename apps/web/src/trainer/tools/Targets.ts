import { Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TextField } from "../../../../../packages/ui/src/index.ts"
import { TrainingItem, removedItem } from "../../../../../packages/domain/src/training.ts"
import { ReadClock } from "../Data.ts"
import { choices, describeMark, pendingDates, targetDate, targetDraft, targetReview, targetTallies } from "../TargetProgress.ts"
import { NewAction, ToolProps, action, live, reviseItems, saveItems, saveLayer } from "./Shared.ts"

const NAME_MAX = 60
const SENTENCE_MAX = 240
/** A target stands until removed: kind `assignment`, its name the outcome and its sentence the one value. */
const isTarget = (item: TrainingItem): boolean => item.kind === "assignment" && item.technique === "targets"

const Message = UiSchema.TaggedEnum({
  Name: { value: Schema.String },
  Sentence: { value: Schema.String },
  SaveTarget: {},
  Rename: { id: Schema.String },
  CancelEdit: {},
  AskRemove: { id: Schema.String },
  ConfirmRemove: {},
  CancelRemove: {},
  Mark: { target: Schema.String, outcome: Schema.String },
  Review: { date: Schema.String, snapshot: Schema.String, discard: Schema.Boolean },
  /** The day's moment, freshened when the screen returns to view. */
  Today: { now: Schema.Number },
  TargetReady: { id: Schema.String, at: Schema.Number, name: Schema.String, sentence: Schema.String },
  MarkReady: { at: Schema.Number, target: Schema.String, outcome: Schema.String },
  ReviewReady: { at: Schema.Number, date: Schema.String, snapshot: Schema.String, discard: Schema.Boolean },
  Progress: { status: Schema.String },
  Saved: {},
  Failed: {}
})

const Model = Schema.Struct({
  name: Schema.String,
  sentence: Schema.String,
  retry: Schema.NullOr(TrainingItem),
  editId: Schema.NullOr(Schema.String),
  removeId: Schema.NullOr(Schema.String),
  /** The moment the screen last came back to view, as an event fact. */
  today: Schema.Number,
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

const blank = { retry: null, name: "", sentence: "", editId: null, removeId: null, busy: false, status: null }

/**
 * Prospective Memory: a list of "when this happens, I will notice" targets,
 * each with its own Remembered, Missed and Undecided counts. A result given
 * today for a target replaces that target's result for today.
 */
export const Targets = Html.component({
  name: "TargetsExercise",
  props: ToolProps,
  model: Model,
  message: Message,
  restore: false
}).make({
  init: () => ({ ...blank, today: 0 }),
  subscriptions: () => [
    Subscription.make("clock", Stream.mergeAll([
      Stream.make(null), Stream.tick("1 minute"), Stream.fromEventListener(window, "focus"), Stream.fromEventListener(document, "visibilitychange")
    ], { concurrency: "unbounded" }).pipe(
      Stream.filter(() => !document.hidden), Stream.map(() => Message.Today({ now: Date.now() }))))
  ],
  update: {
    Name: ($, { value }) => $.evolve({ name: value.slice(0, NAME_MAX), status: null }),
    Sentence: ($, { value }) => $.evolve({ sentence: value.slice(0, SENTENCE_MAX), status: null }),
    SaveTarget: ($) => {
      if ($.model.busy) return $.model
      const name = $.model.name.trim()
      const sentence = $.model.sentence.trim()
      if (name === "" || sentence === "") return $.evolve({ status: "Give the target a short name and a sentence." })
      const existing = live($.props.records, $.props.dreams).find((item) => item.id === $.model.editId)
      if ($.model.editId && !existing) return $.evolve({ status: "This target has changed. Reopen your list." })
      if (existing === undefined)
        return $.evolve({ busy: true, status: null }).run(NewAction.make().pipe(Command.map((facts) =>
          Message.TargetReady({ ...facts, name, sentence }))))
      return $.evolve({ busy: true, status: null }).run(
        reviseItems($.props.ownerId, [{ ...existing, outcome: name, values: [sentence] }], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    Rename: ($, { id }) => {
      const target = live($.props.records, $.props.dreams).find((item) => item.id === id)
      return target === undefined || $.model.busy
        ? $.model
        : $.evolve({ ...blank, editId: id, name: target.outcome ?? "", sentence: target.values?.[0] ?? "" })
    },
    CancelEdit: ($) => ({ ...$.model, ...blank }),
    AskRemove: ($, { id }) => ($.model.busy ? $.model : $.evolve({ removeId: id, status: null })),
    // Removing a target keeps its earlier practice in history.
    ConfirmRemove: ($) => {
      const target = live($.props.records, $.props.dreams).find((item) => item.id === $.model.removeId)
      if (target === undefined || $.model.busy) return $.model
      return $.evolve({ busy: true, status: null }).run(
        reviseItems($.props.ownerId, [removedItem(target)], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    CancelRemove: ($) => $.evolve({ removeId: null }),
    Mark: ($, { target, outcome }) => {
      if ($.model.busy) return $.model
      return $.evolve({ busy: true, status: null }).run(ReadClock.make().pipe(
        Command.map(at => Message.MarkReady({ at, target, outcome }))))
    },
    Review: ($, { date, snapshot, discard }) => {
      if ($.model.busy) return $.model
      return $.evolve({ busy: true, status: null }).run(ReadClock.make().pipe(
        Command.map(at => Message.ReviewReady({ at, date, snapshot, discard }))))
    },
    Today: ($, { now }) => $.evolve({ today: now }),
    TargetReady: ($, { id, at, name, sentence }) => {
      if (!$.model.busy) return $.model
      const retry = $.model.retry ?? action("assignment", "targets", id, at)
      return $.evolve({ retry }).run(
        saveItems($.props.ownerId, [{ ...retry, outcome: name, values: [sentence] }], saved =>
          saved ? Message.Saved() : Message.Failed())
      )
    },
    MarkReady: ($, { at, target, outcome }) => {
      if (!$.model.busy) return $.model
      const original = live($.props.records, $.props.dreams).find(i => isTarget(i) && i.id === target)
      if (!original) return $.evolve({ busy: false, status: "This target has changed. Reopen your list." })
      return $.evolve({ today: at }).run(
        saveItems($.props.ownerId, [targetDraft(original, outcome, at)], saved =>
          saved ? Message.Progress({ status: "Review your marks before saving progress." }) : Message.Failed())
      )
    },
    ReviewReady: ($, { at, date, snapshot, discard }) => {
      if (!$.model.busy) return $.model
      const board = targetReview($.props.records, date, at)
      if (board.blocked || !board.drafts.length || snapshot !== board.snapshot)
        return $.evolve({ busy: false, status: "Your marks have changed. Review them again." })
      if (!discard && (!board.score.total || !Schema.is(TrainingItem)(board.item)))
        return $.evolve({ busy: false, status: "Choose at least one remembered or missed cue and keep up to 128 targets." })
      const clear = board.drafts.map(item => ({ ...removedItem(item), updatedAt: at }))
      const status = discard ? "Unsaved marks discarded." : "One practice in History · " + board.score.label
      return $.evolve({ status: null }).run(
        saveItems($.props.ownerId, discard ? clear : [board.item, ...clear], saved =>
          saved ? Message.Progress({ status }) : Message.Failed())
      )
    },
    Progress: ($, { status }) => $.evolve({ busy: false, status }),
    Saved: ($) => ({
      ...$.model,
      ...blank,
      status: $.model.editId !== null
        ? "Target updated on this device."
        : $.model.removeId !== null
        ? "Target removed. Its earlier practice stays in history."
        : "Target added on this device."
    }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn't save. Please try again." })
  },
  view: (h, m) => {
    if (m.today === 0) return h.div.class("ex")
    const items = live(h.props.records, h.props.dreams)
    const targets = items.filter(isTarget).sort((a, b) => a.at - b.at)
    const now = m.today
    const today = targetDate(now)
    const board = targetReview(h.props.records, today, now)
    const tally = targetTallies(items)
    const dates = [today, ...pendingDates(items).filter(date => date !== today)]
    return h.div.class("ex").children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children("Your targets"),
        h.p.class("ex-copy").children(
          "Pick a cue and decide what to remember. Save progress to record one practice for the day. Later changes update that practice."
        ),
        targets.length === 0 && h.p.class("ex-copy").children("For example, when you see your hands, remember to count your fingers."),
        targets.map((target) => {
          const name = target.outcome ?? ""
          const result = board.marks.find(mark => mark.id === target.id)?.result
          return h.article.key(target.id).class("ex-target").children(
            h.h4.class("ex-name").children(name),
            h.p.class("ex-copy").children(target.values?.[0] ?? ""),
            h.p.class("ex-tally").children(`All time: ${tally(target.id)}`),
            h.div.class("ex-row").attr("role", "group").attr("aria-label", `Result today for ${name}`).children(
              choices.map((option) =>
                Button(h, {
                  variant: result === option ? "primary" : "ghost",
                  size: "sm",
                  disabled: m.busy || board.blocked,
                  onPress: Message.Mark({ target: target.id, outcome: option })
                })
                  .attr("aria-pressed", result === option ? "true" : "false")
                  .children(option)
              )
            ),
            m.removeId === target.id
              ? h.div.class("ex-stack").children(
                  h.p.class("ex-copy").children("Remove this target? Its earlier practice stays in history."),
                  h.div.class("ex-row").children(
                    Button(h, { variant: "danger", size: "sm", disabled: m.busy, onPress: Message.ConfirmRemove() }).children("Remove target"),
                    Button(h, { variant: "ghost", size: "sm", disabled: m.busy, onPress: Message.CancelRemove() }).children("Keep it")
                  )
                )
              : h.div.class("ex-row").children(
                  Button(h, { variant: "quiet", size: "sm", disabled: m.busy, onPress: Message.Rename({ id: target.id }) }).children("Rename"),
                  Button(h, { variant: "quiet", size: "sm", disabled: m.busy, onPress: Message.AskRemove({ id: target.id }) }).children("Remove")
                )
          )
        })
      ),
      dates.map(date => {
        const review = date === today ? board : targetReview(h.props.records, date, now)
        if (!review.drafts.length && !review.prior && !review.blocked) return null
        const reviewAction = (discard: boolean) => Message.Review({ date, snapshot: review.snapshot, discard })
        return h.section.key(date).class("ex-card").children(
          h.h3.class("ex-title").children(date === today ? "Today’s review" : "Review · " + date),
          h.p.class("ex-tally").attr("aria-live", "polite").children(review.score.label),
          h.p.class("ex-copy").children(review.marks.map(describeMark).join(" · ")),
          h.p.class("ex-copy").children("Pending and undecided cues stay outside the score."),
          review.blocked ? h.p.class("ex-copy").children("Resolve the conflicting marks in History first.") :
            review.drafts.length ? h.div.class("ex-row").children(
              Button(h, { size: "sm", variant: "primary", disabled: m.busy || !review.score.total,
                onPress: reviewAction(false) }).children(review.prior ? "Update progress" : "Save progress"),
              Button(h, { size: "sm", variant: "ghost", disabled: m.busy, onPress: reviewAction(true) }).children("Discard marks")
            ) : h.p.class("ex-copy").children("Saved in History.")
        )
      }),
      h.form.class("ex-card").attr("novalidate", "").on("submit", Message.SaveTarget()).children(
        h.h3.class("ex-title").children(m.editId === null ? "Add a target" : "Rename this target"),
        TextField(h, {
          key: "name",
          label: "Short name",
          value: m.name,
          error: null,
          autocomplete: "off",
          maxlength: NAME_MAX,
          placeholder: "Hands",
          onUpdate: (value) => Message.Name({ value })
        }),
        TextField(h, {
          key: "sentence",
          label: "When this happens, I will",
          value: m.sentence,
          error: null,
          autocomplete: "off",
          maxlength: SENTENCE_MAX,
          placeholder: "When I see my hands, I will count my fingers",
          onUpdate: (value) => Message.Sentence({ value })
        }),
        m.status !== null && h.p.class("ex-status").attr("role", "status").children(m.status),
        h.div.class("ex-row").children(
          m.editId !== null && Button(h, { variant: "ghost", size: "sm", disabled: m.busy, onPress: Message.CancelEdit() }).children("Cancel"),
          Button(h, {
            type: "submit",
            variant: "primary",
            size: "sm",
            disabled: m.busy || m.name.trim() === "" || m.sentence.trim() === ""
          }).children(m.editId === null ? "Add target" : "Save target")
        )
      )
    )
  }
}).pipe(Component.provide([saveLayer, NewAction.layer, ReadClock.layer]))
