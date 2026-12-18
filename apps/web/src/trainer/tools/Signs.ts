import { Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, TextArea } from "../../../../../packages/ui/src/index.ts"
import { signs } from "../Lessons.ts"
import { TrainingItem } from "../../../../../packages/domain/src/training.ts"
import { NewAction, ToolProps, action, live, saveItems, saveLayer } from "./Shared.ts"

type Sign = (typeof signs)[number]

/** Fictional scenes, each with the kind it is usually filed under. */
const scenes: ReadonlyArray<{ readonly scene: string; readonly common: Sign; readonly why: string }> = [
  { scene: "A boat floats above the rooftops, sails full, with no water anywhere.", common: "Form", why: "a thing doing what no boat can." },
  { scene: "You are back at school with an exam today and cannot remember the year.", common: "Context", why: "a place and time that do not fit." },
  { scene: "A friend on the phone speaks in a voice that is not theirs, and you go on talking.", common: "Action", why: "someone doing the impossible, taken as normal." },
  { scene: "You know the street is wrong before you can say why, and keep walking.", common: "Inner Awareness", why: "a feeling that does not fit waking life." },
  { scene: "The clock reads 25:90. You look away and back, and it still does.", common: "Action", why: "a device behaving impossibly." },
  { scene: "Your teeth fall into your hand, painlessly, and you feel only mild surprise.", common: "Form", why: "your own body, changed." }
]

const reflections: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: "It broke a physical law", label: "It broke a physical law" },
  { value: "It echoed a recurring theme", label: "It echoed a theme of mine" },
  { value: "My reaction was oddly calm", label: "My reaction was oddly calm" },
  { value: "Not sure yet", label: "I'm not sure yet" }
]

const Message = UiSchema.TaggedEnum({
  Another: {},
  PickedCategory: { value: Schema.String },
  PickedReflection: { value: Schema.String },
  Note: { value: Schema.String },
  Submit: {},
  /** An identity and moment for the action, minted by the command. */
  Minted: { id: Schema.String, at: Schema.Number },
  Saved: {},
  Failed: {}
})

const Model = Schema.Struct({
  scene: Schema.Number,
  category: Schema.NullOr(Schema.String),
  reflection: Schema.NullOr(Schema.String),
  note: Schema.String,
  retry: Schema.NullOr(TrainingItem),
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

/**
 * Dream Signs, as practice: a fictional scene is classified as Inner
 * Awareness, Action, Form or Context, then reflected on. Each saved attempt
 * is one practice record; the next scene follows.
 */
export const Signs = Html.component({
  name: "SignsExercise",
  props: ToolProps,
  model: Model,
  message: Message,
  restore: false
}).make({
  // The scene moves on with every practice already kept.
  init: ($) => ({
    scene: live($.props.records, $.props.dreams).filter((item) => item.kind === "practice" && item.technique === "signs").length % scenes.length,
    category: null,
    reflection: null,
    note: "",
    retry: null,
    busy: false,
    status: null
  }),
  update: {
    Another: ($) => $.evolve({ retry: null, scene: ($.model.scene + 1) % scenes.length, category: null, reflection: null, status: null }),
    PickedCategory: ($, { value }) => $.evolve({ category: value, status: null }),
    PickedReflection: ($, { value }) => $.evolve({ reflection: value, status: null }),
    Note: ($, { value }) => $.evolve({ note: value }),
    Submit: ($) => {
      const { category, reflection } = $.model
      if ($.model.busy || category === null || reflection === null) return $.model
      return $.evolve({ busy: true, status: null }).run(
        NewAction.make().pipe(Command.map((facts) => Message.Minted(facts)))
      )
    },
    // The identity is kept before the save, so a retry reuses it.
    Minted: ($, { id, at }) => {
      const { category, reflection, note } = $.model
      if (!$.model.busy || category === null || reflection === null) return $.model
      const scene = scenes[$.model.scene]?.scene ?? ""
      const words = note.trim()
      const retry = $.model.retry ?? action("practice", "signs", id, at)
      return $.evolve({ retry, status: null }).run(
        saveItems($.props.ownerId, [{
          ...retry,
          outcome: category,
          values: [`Sign: ${scene}`, `Reflection: ${reflection}`],
          ...(words === "" ? {} : { note: words })
        }], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    Saved: ($) =>
      $.evolve({
        scene: ($.model.scene + 1) % scenes.length,
        category: null,
        reflection: null,
        note: "",
        retry: null,
        busy: false,
        status: $.model.category === null ? "Noted." : `Noted as ${$.model.category}.`
      }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn't save. Please try again." })
  },
  view: (h, m) => {
    const scene = scenes[m.scene] ?? scenes[0]!
    return h.div.class("ex").children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children("Classify a dream sign"),
        h.p.class("ex-copy").children("A fictional scene. Say what kind of sign it is, then what gave it away."),
        h.p.class("ex-scene").attr("aria-live", "polite").children(scene.scene),
        ChoiceGroup(h, {
          key: "category",
          value: m.category ?? "",
          items: signs.map((sign) => ({ value: sign, label: sign })),
          label: "Kind of dream sign",
          onPicked: (value) => Message.PickedCategory({ value })
        }),
        m.category !== null && h.p.class("ex-copy").children(`Often filed under ${scene.common}: ${scene.why}`),
        ChoiceGroup(h, {
          key: "reflection",
          value: m.reflection ?? "",
          items: reflections,
          label: "What gave it away",
          onPicked: (value) => Message.PickedReflection({ value })
        }),
        TextArea(h, {
          key: "note",
          label: "Your own observation (optional)",
          value: m.note,
          rows: 2,
          error: null,
          maxlength: 4000,
          onUpdate: (value) => Message.Note({ value })
        }),
        m.status !== null && h.p.class("ex-status").attr("role", "status").children(m.status),
        h.div.class("ex-row").children(
          Button(h, { variant: "ghost", size: "sm", disabled: m.busy, onPress: Message.Another() }).children("Another sign"),
          Button(h, {
            variant: "primary",
            size: "sm",
            disabled: m.busy || m.category === null || m.reflection === null,
            onPress: Message.Submit()
          }).children("Save this practice")
        )
      )
    )
  }
}).pipe(Component.provide([saveLayer, NewAction.layer]))
