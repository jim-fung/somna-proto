import { Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, TextArea } from "../../../../../packages/ui/src/index.ts"
import { formatDay, headingOf } from "../../domain/Dream.ts"
import { TrainingItem } from "../../../../../packages/domain/src/training.ts"
import { NewAction, ToolProps, action, saveItems, saveLayer } from "./Shared.ts"

const methods: ReadonlyArray<string> = [
  "Rubbed my hands",
  "Looked closely at details",
  "Touched something",
  "Spun around",
  "Said it out loud",
  "Stayed still and watched"
]

const outcomes: ReadonlyArray<string> = [
  "Dream stayed clear",
  "Dream faded",
  "I woke",
  "Not sure"
]

const Message = UiSchema.TaggedEnum({
  PickedMethod: { value: Schema.String },
  PickedOutcome: { value: Schema.String },
  Dream: { value: Schema.String },
  Note: { value: Schema.String },
  Submit: {},
  /** An identity and moment for the action, minted by the command. */
  Minted: { id: Schema.String, at: Schema.Number },
  Saved: {},
  Failed: {}
})

const Model = Schema.Struct({
  method: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.String),
  /** The linked dream's id, or empty for none. */
  dream: Schema.String,
  note: Schema.String,
  retry: Schema.NullOr(TrainingItem),
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

const blank = { method: null, outcome: null, dream: "", note: "", retry: null, busy: false, status: null }
const options = (values: ReadonlyArray<string>) => values.map((value) => ({ value, label: value }))

/**
 * Dream Stabilisation, as an observation: once you knew you were dreaming,
 * what you did and whether the dream held. A dream can be linked, or not.
 */
export const Stabilize = Html.component({
  name: "StabilizeExercise",
  props: ToolProps,
  model: Model,
  message: Message,
  restore: false
}).make({
  init: () => blank,
  update: {
    PickedMethod: ($, { value }) => $.evolve({ method: value, status: null }),
    PickedOutcome: ($, { value }) => $.evolve({ outcome: value, status: null }),
    Dream: ($, { value }) => $.evolve({ dream: value, status: null }),
    Note: ($, { value }) => $.evolve({ note: value }),
    Submit: ($) => {
      const { method, outcome } = $.model
      if ($.model.busy || method === null || outcome === null) return $.model
      return $.evolve({ busy: true, status: null }).run(
        NewAction.make().pipe(Command.map((facts) => Message.Minted(facts)))
      )
    },
    // The identity is kept before the save, so a retry reuses it.
    Minted: ($, { id, at }) => {
      const { method, outcome, dream, note } = $.model
      if (!$.model.busy || method === null || outcome === null) return $.model
      const words = note.trim()
      const retry = $.model.retry ?? action("practice", "stabilize", id, at)
      return $.evolve({ retry, status: null }).run(
        saveItems($.props.ownerId, [{
          ...retry,
          outcome,
          values: [`Method: ${method}`],
          ...(dream === "" ? {} : { dreamId: dream }),
          ...(words === "" ? {} : { note: words })
        }], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    Saved: ($) => ({ ...blank, status: "Saved on this device." }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn't save. Please try again." })
  },
  view: (h, m) =>
    h.form.class("ex").attr("novalidate", "").on("submit", Message.Submit()).children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children("Log a stabilisation"),
        h.p.class("ex-copy").children("Once you knew you were dreaming, what did you do, and did the dream hold?"),
        ChoiceGroup(h, { key: "method", value: m.method ?? "", items: options(methods), label: "What you did", onPicked: (value) => Message.PickedMethod({ value }) }),
        ChoiceGroup(h, { key: "outcome", value: m.outcome ?? "", items: options(outcomes), label: "What happened", onPicked: (value) => Message.PickedOutcome({ value }) }),
        h.label.class("mn-field").children(
          h.span.class("mn-label").children("Link a dream (optional)"),
          h.select.class("mn-input").value(m.dream).on("change", ({ value }) => Message.Dream({ value })).children(
            h.option.attr("value", "").children("No dream"),
            h.props.dreams.map((dream) =>
              h.option.attr("value", dream.id).children(`${headingOf(dream)} · ${formatDay(dream.createdAt)}`)
            )
          )
        ),
        TextArea(h, { key: "note", label: "Notes (optional)", value: m.note, rows: 2, error: null, maxlength: 4000, onUpdate: (value) => Message.Note({ value }) }),
        m.status !== null && h.p.class("ex-status").attr("role", "status").children(m.status),
        h.div.class("ex-row").children(
          Button(h, {
            type: "submit",
            variant: "primary",
            size: "sm",
            disabled: m.busy || m.method === null || m.outcome === null
          }).children("Save this observation")
        )
      )
    )
}).pipe(Component.provide([saveLayer, NewAction.layer]))
