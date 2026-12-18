import { Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TextArea } from "../../../../../packages/ui/src/index.ts"
import { TrainingItem, TrainingRecord, removedItem } from "../../../../../packages/domain/src/training.ts"
import { Dream } from "../../domain/Dream.ts"
import { NewAction, ToolProps, action, live, reviseItems, saveItems, saveLayer } from "./Shared.ts"

const Step = Schema.Struct({ title: Schema.String, body: Schema.String })

/** One rehearsal: its name, a line about it, and its steps in order. */
export const Plan = Schema.Struct({
  technique: Schema.Literals(["mild", "wild"]),
  title: Schema.String,
  intro: Schema.String,
  steps: Schema.Array(Step)
})
export type Plan = typeof Plan.Type

export const mildPlan: Plan = {
  technique: "mild",
  title: "MILD rehearsal",
  intro: "Revisit a scene and practise recognising it as a dream. Take each step at your own pace.",
  steps: [
    { title: "Settle", body: "Lie still and let your body relax, as if going to sleep." },
    { title: "Recall", body: "Bring back your last dream in as much detail as you can." },
    { title: "Intend", body: "Choose a short phrase in your own words about remembering to recognise a dream." },
    { title: "Rehearse", body: "Picture yourself back in that dream, spotting the clue and realising you are dreaming." },
    { title: "Release", body: "Return to the intention gently each time your mind wanders, and let sleep come." }
  ]
}

export const wildPlan: Plan = {
  technique: "wild",
  title: "WILD rehearsal",
  intro: "Notice what changes as you fall asleep. Stop whenever you like.",
  steps: [
    { title: "Settle", body: "After waking, lie still and let your body grow heavy. If it feels unpleasant, roll over and sleep normally." },
    { title: "Watch", body: "Notice the images behind your eyelids without gripping them." },
    { title: "Sink", body: "Rest your attention on one passing sensation." },
    { title: "Enter", body: "When a scene forms, step into it gently." },
    { title: "Confirm", body: "Look at your hands and ask yourself whether you are dreaming." }
  ]
}

const Message = UiSchema.TaggedEnum({
  Note: { value: Schema.String },
  Begin: {},
  Next: {},
  Stop: {},
  Pause: {},
  Resume: {},
  StartOver: {},
  Discard: {},
  /** Facts minted by the command, with the decision they belong to. */
  Minted: { id: Schema.String, at: Schema.Number, intent: Schema.Literals(["begin", "replace", "finish"]) },
  /** Saved, with where the rehearsal stands now. */
  Saved: { id: Schema.NullOr(Schema.String), at: Schema.Number, step: Schema.Number, status: Schema.String },
  Failed: {}
})

const Model = Schema.Struct({
  /** The rehearsal's one identity, from its first step to its last. */
  id: Schema.NullOr(Schema.String),
  at: Schema.Number,
  /** Keep the first step or completion time until the write is acknowledged. */
  pending: Schema.NullOr(Schema.Struct({ id: Schema.String, at: Schema.Number })),
  note: Schema.String,
  /** The step being read, from zero. */
  step: Schema.Number,
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

const rest = { id: null, at: 0, pending: null, note: "", step: 0, busy: false, status: null }

const isPausedStep = (item: TrainingItem, technique: string): boolean =>
  item.kind === "step" && item.technique === technique

/** The rehearsal left unfinished: the newest step record of this technique. */
const pausedIn = (records: ReadonlyArray<TrainingRecord>, dreams: ReadonlyArray<Dream>, technique: string): TrainingItem | undefined =>
  live(records, dreams)
    .filter((item) => isPausedStep(item, technique))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0]

const stepOf = (item: TrainingItem, count: number): number => {
  const found = /^Step (\d+) of/.exec(item.values?.[0] ?? "")
  return Math.min(count, Math.max(1, found === null ? 1 : Number(found[1])))
}

// A paused step never counts as practice. The final confirmation creates
// a single event and retires the saved step in the same local transaction.
export const Rehearsal = Html.component({
  name: "RehearsalExercise",
  props: Schema.Struct({ ...ToolProps.fields, plan: Plan }),
  model: Model,
  message: Message,
  restore: false
}).make({
  init: () => rest,
  update: {
    Note: ($, { value }) => $.evolve({ note: value }),
    Begin: ($) => {
      if ($.model.busy || $.model.id !== null) return $.model
      return $.evolve({ busy: true, status: null, note: $.model.note.trim() }).run(
        NewAction.make().pipe(Command.map((facts) => Message.Minted({ ...facts, intent: "begin" })))
      )
    },
    // A first step's identity is kept while it is being written, so a retry
    // reuses the id of the original attempt.
    Minted: ($, { id, at, intent }) => {
      if (!$.model.busy) return $.model
      const { technique, steps } = $.props.plan
      if (intent === "finish") {
        const running = $.model.id
        if (running === null) return $.evolve({ busy: false })
        const done = steps.length
        const confirmed = $.model.pending?.at ?? at
        return $.evolve({ pending: { id: running, at: confirmed }, status: null }).run(
          saveItems($.props.ownerId, [{
            id: running, kind: "step", at: $.model.at, updatedAt: confirmed, deleted: true
          }, {
            id: "rehearsal:" + running, kind: "practice", at: confirmed, updatedAt: confirmed, technique,
            note: $.model.note, outcome: `Completed ${done} steps`, values: [`Steps ${done} of ${done}`]
          }], (saved) =>
            saved ? Message.Saved({ id: null, at: 0, step: 0, status: "Rehearsal recorded once in History." }) : Message.Failed()
          )
        )
      }
      const paused = intent === "replace"
        ? pausedIn($.props.records, $.props.dreams, technique)
        : undefined
      if (intent === "replace" && paused === undefined)
        return $.evolve({ busy: false, status: "This rehearsal has changed. Check your saved progress." })
      const identity = $.model.pending ?? { id, at }
      const first = { ...action("step", technique, identity.id, identity.at), note: $.model.note, values: [`Step 1 of ${steps.length}`] }
      return $.evolve({ pending: identity, status: null }).run(
        saveItems($.props.ownerId, intent === "replace" ? [{ ...removedItem(paused!), updatedAt: identity.at }, first] : [first], (saved) =>
          saved ? Message.Saved({ id: identity.id, at: identity.at, step: 0, status: "" }) : Message.Failed()
        )
      )
    },
    Next: ($) => {
      const id = $.model.id
      if ($.model.busy || id === null) return $.model
      const { technique, steps } = $.props.plan
      const progress = $.props.records.find(r => r.item.id === id)
      if (progress?.conflict || progress?.item.deleted || (progress && stepOf(progress.item, steps.length) > $.model.step + 1))
        return { ...rest, status: "This rehearsal has changed. Check your saved progress." }
      const reached = $.model.step + 2
      const at = $.model.at
      if (reached <= steps.length) {
        return $.evolve({ busy: true, status: null }).run(
          reviseItems($.props.ownerId, [{ id, kind: "step", at, updatedAt: at, technique, note: $.model.note, values: [`Step ${reached} of ${steps.length}`] }], (saved) =>
            saved ? Message.Saved({ id, at, step: reached - 1, status: "" }) : Message.Failed()
          )
        )
      }
      return $.evolve({ busy: true, status: null }).run(
        NewAction.make().pipe(Command.map((facts) => Message.Minted({ ...facts, intent: "finish" })))
      )
    },
    Stop: ($) => {
      const { id, at, busy } = $.model
      if (busy || id === null) return $.model
      return $.evolve({ busy: true, status: null }).run(
        reviseItems($.props.ownerId, [{ id, kind: "step", at, updatedAt: at, deleted: true }], saved =>
          saved ? Message.Saved({ id: null, at: 0, step: 0, status: "Ended without recording a practice." }) : Message.Failed()
        )
      )
    },
    Pause: ($) =>
      $.model.id === null || $.model.busy ? $.model : rest,
    Resume: ($) => {
      const paused = pausedIn($.props.records, $.props.dreams, $.props.plan.technique)
      return paused === undefined || $.model.busy
        ? $.model
        : { ...rest, id: paused.id, note: paused.note ?? "", at: paused.at, step: stepOf(paused, $.props.plan.steps.length) - 1 }
    },
    StartOver: ($) => {
      const paused = pausedIn($.props.records, $.props.dreams, $.props.plan.technique)
      if (paused === undefined || $.model.busy || $.model.id !== null) return $.model
      return $.evolve({ busy: true, status: null, note: paused.note ?? "" }).run(
        NewAction.make().pipe(Command.map((facts) => Message.Minted({ ...facts, intent: "replace" })))
      )
    },
    Discard: ($) => {
      const paused = pausedIn($.props.records, $.props.dreams, $.props.plan.technique)
      if (paused === undefined || $.model.busy || $.model.id !== null) return $.model
      return $.evolve({ busy: true, status: null }).run(
        reviseItems($.props.ownerId, [removedItem(paused)], (saved) =>
          saved ? Message.Saved({ id: null, at: 0, step: 0, status: "Rehearsal discarded." }) : Message.Failed()
        )
      )
    },
    Saved: ($, saved) => ({ busy: false, note: saved.id ? $.model.note : "", id: saved.id, at: saved.at, pending: null, step: saved.step, status: saved.status === "" ? null : saved.status }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn't save. Please try again." })
  },
  view: (h, m) => {
    const plan = h.props.plan
    const count = plan.steps.length
    const disabled = m.busy
    return h.div.class("ex").children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children(plan.title),
        h.p.class("ex-copy").children(plan.intro),
        m.id === null
          ? (() => {
              const paused = pausedIn(h.props.records, h.props.dreams, plan.technique)
              return paused === undefined
                ? h.div.class("ex-stack").children(
                    h.p.class("ex-copy").children(`${count} short steps. Your place is kept if you leave part-way.`),
                    TextArea(h, { key: "note", label: plan.technique === "mild" ? "My intention (optional)" : "My observation (optional)",
                      value: m.note, rows: 2, error: null, maxlength: 4000, onUpdate: value => Message.Note({ value }) }),
                    Button(h, { variant: "primary", size: "sm", disabled, onPress: Message.Begin() }).children("Begin")
                  )
                : h.div.class("ex-stack").children(
                    h.p.class("ex-copy").children(`Paused at step ${stepOf(paused, count)} of ${count}.`),
                    paused.note && h.p.class("ex-scene").children(paused.note),
                    h.div.class("ex-row").children(
                      Button(h, { variant: "primary", size: "sm", disabled, onPress: Message.Resume() }).children("Resume"),
                      Button(h, { variant: "ghost", size: "sm", disabled, onPress: Message.StartOver() }).children("Start over"),
                      Button(h, { variant: "quiet", size: "sm", disabled, onPress: Message.Discard() }).children("Discard")
                    )
                  )
            })()
          : (() => {
              const step = plan.steps[m.step] ?? plan.steps[count - 1]!
              const last = m.step + 1 === count
              return h.div.class("ex-stack").children(
                h.p.class("ex-tally").attr("aria-live", "polite").children(`Step ${m.step + 1} of ${count}`),
                h.h4.class("ex-name").children(step.title),
                h.p.class("ex-scene").children(step.body),
                m.note && h.p.class("ex-scene").children(m.note),
                h.p.class("ex-copy").children("Pause keeps your place. Ending early discards this rehearsal. Only Record practice adds it to History."),
                h.div.class("ex-row").children(
                  Button(h, { variant: "primary", size: "sm", disabled, onPress: Message.Next() }).children(last ? "Record practice" : "Next step"),
                  Button(h, { variant: "ghost", size: "sm", disabled, onPress: Message.Pause() }).children("Pause"),
                  Button(h, { variant: "quiet", size: "sm", disabled, onPress: Message.Stop() }).children("End without logging")
                )
              )
            })(),
        m.status !== null && h.p.class("ex-status").attr("role", "status").children(m.status)
      )
    )
  }
}).pipe(Component.provide([saveLayer, NewAction.layer]))
