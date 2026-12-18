import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, TextArea } from "../../../../../packages/ui/src/index.ts"
import { ToolProps, action, duration, fromInput, localInput, minutes, saveItems, saveLayer, stamp } from "./Shared.ts"

const activities: ReadonlyArray<string> = [
  "Sat quietly",
  "Read the lesson",
  "Recalled my dream",
  "Restroom",
  "Something else"
]

const results: ReadonlyArray<string> = [
  "Lucid after returning",
  "Slept, not lucid",
  "Stayed awake",
  "Not sure yet"
]

const Message = UiSchema.TaggedEnum({
  Woke: { value: Schema.String },
  Returned: { value: Schema.String },
  PickedActivity: { value: Schema.String },
  PickedResult: { value: Schema.String },
  Note: { value: Schema.String },
  Submit: {},
  Saved: {},
  Failed: {}
})

const Model = Schema.Struct({
  /** `datetime-local` values, as the person typed them. */
  woke: Schema.String,
  returned: Schema.String,
  activity: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  note: Schema.String,
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

const options = (values: ReadonlyArray<string>) => values.map((value) => ({ value, label: value }))

/**
 * Wake Back to Bed, as a log of what happened: when you woke, when you got
 * back into bed, what you did while awake and how it went. Somna sets no
 * alarm here; the time is the actual waking.
 */
export const WakeBack = Html.component({
  name: "WakeBackExercise",
  props: ToolProps,
  model: Model,
  message: Message,
  restore: false
}).make({
  init: () => ({ woke: localInput(Date.now()), returned: "", activity: null, result: null, note: "", busy: false, status: null }),
  update: {
    Woke: ($, { value }) => $.evolve({ woke: value, status: null }),
    Returned: ($, { value }) => $.evolve({ returned: value, status: null }),
    PickedActivity: ($, { value }) => $.evolve({ activity: value, status: null }),
    PickedResult: ($, { value }) => $.evolve({ result: value, status: null }),
    Note: ($, { value }) => $.evolve({ note: value }),
    Submit: ($) => {
      if ($.model.busy) return $.model
      const now = Date.now()
      const wokeAt = fromInput($.model.woke)
      if (wokeAt === null) return $.evolve({ status: "Enter when you woke." })
      if (wokeAt > now) return $.evolve({ status: "The waking can't be in the future." })
      const backAt = fromInput($.model.returned)
      if ($.model.returned && (backAt === null || backAt > now)) return $.evolve({ status: "Use a return time up to now." })
      if ($.props.records.some(r => !r.item.deleted && r.item.kind === "practice" && r.item.technique === "wbtb" && (r.item.at === wokeAt || r.item.id === "wbtb:" + wokeAt)))
        return $.evolve({ status: "This wake-up is already in your history. Edit it there." })
      if (backAt !== null && backAt < wokeAt) return $.evolve({ status: "Going back to bed can't be before waking." })
      const words = $.model.note.trim()
      return $.evolve({ busy: true, status: null }).run(
        saveItems($.props.ownerId, [{
          ...action("practice", "wbtb", wokeAt), id: "wbtb:" + wokeAt,
          outcome: $.model.result ?? (backAt === null ? "Woke, not yet back in bed" : "Returned to bed"),
          ...(backAt === null ? {} : { endAt: backAt }),
          values: [
            backAt === null ? "Still awake" : `Back in bed ${stamp(backAt)}`,
            backAt === null ? null : `Awake for ${duration(minutes(wokeAt, backAt))}`,
            $.model.activity === null ? null : `While awake: ${$.model.activity}`
          ].filter((line): line is string => line !== null),
          ...(words === "" ? {} : { note: words })
        }], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    Saved: ($) => ({
      woke: localInput(Date.now()),
      returned: "",
      activity: null,
      result: null,
      note: "",
      busy: false,
      status: "Saved on this device."
    }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn't save. Please try again." })
  },
  view: (h, m) =>
    h.form.class("ex").attr("novalidate", "").on("submit", Message.Submit()).children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children("Log a wake-back-to-bed"),
        h.p.class("ex-copy").children(
          "Record a wake-up that already happened. Use your phone’s Clock for any alarm."
        ),
        h.label.class("mn-field").children(
          h.span.class("mn-label").children("When you woke"),
          h.input.class("mn-input").attr("type", "datetime-local").value(m.woke).on("input", ({ value }) => Message.Woke({ value }))
        ),
        h.label.class("mn-field").children(
          h.span.class("mn-label").children("Back in bed (leave empty if not yet)"),
          h.input.class("mn-input").attr("type", "datetime-local").value(m.returned).on("input", ({ value }) => Message.Returned({ value }))
        ),
        ChoiceGroup(h, { key: "activity", value: m.activity ?? "", items: options(activities), label: "What you did while awake", onPicked: (value) => Message.PickedActivity({ value }) }),
        ChoiceGroup(h, { key: "result", value: m.result ?? "", items: options(results), label: "How it went", onPicked: (value) => Message.PickedResult({ value }) }),
        TextArea(h, { key: "note", label: "Notes (optional)", value: m.note, rows: 2, error: null, maxlength: 4000, onUpdate: (value) => Message.Note({ value }) }),
        m.status !== null && h.p.class("ex-status").attr("role", "status").children(m.status),
        h.div.class("ex-row").children(
          Button(h, { type: "submit", variant: "primary", size: "sm", disabled: m.busy }).children("Save this waking")
        )
      )
    )
}).pipe(Component.provide(saveLayer))
