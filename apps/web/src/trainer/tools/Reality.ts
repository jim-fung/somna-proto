import { Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, TextArea } from "../../../../../packages/ui/src/index.ts"
import { TrainingItem } from "../../../../../packages/domain/src/training.ts"
import { NewAction, ToolProps, action, saveItems, saveLayer } from "./Shared.ts"

const checks: ReadonlyArray<string> = [
  "Count your fingers",
  "Re-read a line of text",
  "Recall the last few minutes",
  "Look at a clock twice",
  "Look at your hands"
]

const cues: ReadonlyArray<string> = [
  "On purpose, just now",
  "Hands",
  "Text or a screen",
  "A clock",
  "A doorway",
  "A mirror",
  "Someone spoke",
  "Something felt odd"
]

/** The conscious part of the check: whether reality was truly questioned. */
const outcomes: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "Mindful", label: "I paused to consider it" },
  { value: "Automatic", label: "I did it automatically" },
  { value: "Unsure", label: "Not sure" }
]

const Message = UiSchema.TaggedEnum({
  PickedCheck: { value: Schema.String },
  PickedCue: { value: Schema.String },
  PickedOutcome: { value: Schema.String },
  Note: { value: Schema.String },
  Submit: {},
  /** An identity and moment for the action, minted by the command. */
  Minted: { id: Schema.String, at: Schema.Number },
  Saved: {},
  Failed: {}
})

const Model = Schema.Struct({
  check: Schema.NullOr(Schema.String),
  cue: Schema.NullOr(Schema.String),
  outcome: Schema.NullOr(Schema.String),
  note: Schema.String,
  retry: Schema.NullOr(TrainingItem),
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

const blank = { check: null, cue: null, outcome: null, note: "", retry: null, busy: false, status: null }

const options = (values: ReadonlyArray<string>) => values.map((value) => ({ value, label: value }))

/**
 * Reality Testing, as a daytime log: the check, the cue that brought it to
 * mind, and above all whether it was done mindfully or on autopilot.
 */
export const Reality = Html.component({
  name: "RealityExercise",
  props: ToolProps,
  model: Model,
  message: Message,
  restore: false
}).make({
  init: () => blank,
  update: {
    PickedCheck: ($, { value }) => $.evolve({ check: value, status: null }),
    PickedCue: ($, { value }) => $.evolve({ cue: value, status: null }),
    PickedOutcome: ($, { value }) => $.evolve({ outcome: value, status: null }),
    Note: ($, { value }) => $.evolve({ note: value }),
    Submit: ($) => {
      const { check, cue, outcome } = $.model
      if ($.model.busy || check === null || cue === null || outcome === null) return $.model
      return $.evolve({ busy: true, status: null }).run(
        NewAction.make().pipe(Command.map((facts) => Message.Minted(facts)))
      )
    },
    // The identity is kept before the save, so a retry reuses it.
    Minted: ($, { id, at }) => {
      const { check, cue, outcome, note } = $.model
      if (!$.model.busy || check === null || cue === null || outcome === null) return $.model
      const words = note.trim()
      const retry = $.model.retry ?? action("practice", "reality", id, at)
      return $.evolve({ retry, status: null }).run(
        saveItems($.props.ownerId, [{
          ...retry,
          outcome,
          values: [`Check: ${check}`, `Cue: ${cue}`],
          ...(words === "" ? {} : { note: words })
        }], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    Saved: ($) => ({ ...blank, status: `Noted: ${$.model.outcome ?? ""} check.` }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn't save. Please try again." })
  },
  view: (h, m) =>
    h.div.class("ex").children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children("Log a reality check"),
        h.p.class("ex-copy").children("When it is safe to pause, try one check. Record the cue and how it went."),
        ChoiceGroup(h, { key: "check", value: m.check ?? "", items: options(checks), label: "Which check you did", onPicked: (value) => Message.PickedCheck({ value }) }),
        ChoiceGroup(h, { key: "cue", value: m.cue ?? "", items: options(cues), label: "What brought it to mind", onPicked: (value) => Message.PickedCue({ value }) }),
        ChoiceGroup(h, { key: "outcome", value: m.outcome ?? "", items: outcomes, label: "How you did it", onPicked: (value) => Message.PickedOutcome({ value }) }),
        TextArea(h, { key: "note", label: "Notes (optional)", value: m.note, rows: 2, error: null, maxlength: 4000, onUpdate: (value) => Message.Note({ value }) }),
        m.status !== null && h.p.class("ex-status").attr("role", "status").children(m.status),
        h.div.class("ex-row").children(
          Button(h, {
            variant: "primary",
            size: "sm",
            disabled: m.busy || m.check === null || m.cue === null || m.outcome === null,
            onPress: Message.Submit()
          }).children("Save this check")
        )
      )
    )
}).pipe(Component.provide([saveLayer, NewAction.layer]))
