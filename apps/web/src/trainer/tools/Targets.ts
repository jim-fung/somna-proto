import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TextField } from "../../../../../packages/ui/src/index.ts"
import { TrainingItem, removedItem } from "../../../../../packages/domain/src/training.ts"
import { ToolProps, action, dayOf, live, saveItems, saveLayer } from "./Shared.ts"

const NAME_MAX = 60
const SENTENCE_MAX = 240
const results: ReadonlyArray<string> = ["Remembered", "Missed", "Undecided"]

/** A target stands until removed: kind `assignment`, its name the outcome and its sentence the one value. */
const isTarget = (item: TrainingItem): boolean => item.kind === "assignment" && item.technique === "targets"
const isAttempt = (item: TrainingItem): boolean => item.kind === "practice" && item.technique === "targets"
const targetOf = (item: TrainingItem): string => item.id.startsWith("target:") ? item.id.split(":")[1] : ""
const newest = (a: TrainingItem, b: TrainingItem): number => b.updatedAt - a.updatedAt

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
  /** A result was saved; it is kept so a change updates that record rather than adding one. */
  Marked: { attempt: Schema.Struct({ target: Schema.String, id: Schema.String, at: Schema.Number, outcome: Schema.String }) },
  Saved: {},
  Failed: {}
})

const Attempt = Schema.Struct({ target: Schema.String, id: Schema.String, at: Schema.Number, outcome: Schema.String })

const Model = Schema.Struct({
  name: Schema.String,
  sentence: Schema.String,
  editId: Schema.NullOr(Schema.String),
  removeId: Schema.NullOr(Schema.String),
  session: Schema.Array(Attempt),
  busy: Schema.Boolean,
  status: Schema.NullOr(Schema.String)
})

const blank = { name: "", sentence: "", editId: null, removeId: null, busy: false, status: null }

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
  init: () => ({ ...blank, session: [] }),
  update: {
    Name: ($, { value }) => $.evolve({ name: value.slice(0, NAME_MAX), status: null }),
    Sentence: ($, { value }) => $.evolve({ sentence: value.slice(0, SENTENCE_MAX), status: null }),
    SaveTarget: ($) => {
      if ($.model.busy) return $.model
      const name = $.model.name.trim()
      const sentence = $.model.sentence.trim()
      if (name === "" || sentence === "") return $.evolve({ status: "Give the target a short name and a sentence." })
      const existing = live($.props.records, $.props.dreams).find((item) => item.id === $.model.editId)
      const item: TrainingItem = existing === undefined
        ? { ...action("assignment", "targets", Date.now()), outcome: name, values: [sentence] }
        : { ...existing, updatedAt: Date.now(), outcome: name, values: [sentence] }
      return $.evolve({ busy: true, status: null }).run(
        saveItems($.props.ownerId, [item], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    Rename: ($, { id }) => {
      const target = live($.props.records, $.props.dreams).find((item) => item.id === id)
      return target === undefined || $.model.busy
        ? $.model
        : $.evolve({ ...blank, session: $.model.session, editId: id, name: target.outcome ?? "", sentence: target.values?.[0] ?? "" })
    },
    CancelEdit: ($) => ({ ...$.model, ...blank }),
    AskRemove: ($, { id }) => ($.model.busy ? $.model : $.evolve({ removeId: id, status: null })),
    // Removing a target keeps its earlier practice in history.
    ConfirmRemove: ($) => {
      const target = live($.props.records, $.props.dreams).find((item) => item.id === $.model.removeId)
      if (target === undefined || $.model.busy) return $.model
      return $.evolve({ busy: true, status: null }).run(
        saveItems($.props.ownerId, [removedItem(target)], (saved) => (saved ? Message.Saved() : Message.Failed()))
      )
    },
    CancelRemove: ($) => $.evolve({ removeId: null }),
    Mark: ($, { target, outcome }) => {
      if ($.model.busy) return $.model
      const now = Date.now()
      const today = dayOf(now)
      // Today's record for this target: written here, or already kept.
      const mine = $.model.session.find((entry) => entry.target === target && dayOf(entry.at) === today)
      const kept = live($.props.records, $.props.dreams)
        .filter((item) => isAttempt(item) && targetOf(item) === target && dayOf(item.at) === today)
        .sort(newest)[0]
      const previous = kept ?? mine
      const at = previous?.at ?? now
      const date = new Date(now)
      const id = previous?.id ?? ["target", target, date.getFullYear(), date.getMonth() + 1, date.getDate()].join(":")
      const original = $.props.records.find(r => r.item.id === target && !r.conflict && !r.item.deleted)?.item
      if (!original) return $.evolve({ status: "This target has changed. Please reopen your list." })
      const item: TrainingItem = {
        id,
        kind: "practice",
        at,
        updatedAt: now,
        technique: "targets",
        outcome,
        values: [original.outcome ?? "Target"]
      }
      return $.evolve({ busy: true, status: null }).run(
        saveItems($.props.ownerId, [item], (saved) =>
          saved ? Message.Marked({ attempt: { target, id, at, outcome } }) : Message.Failed()
        )
      )
    },
    Marked: ($, { attempt }) => ({
      ...$.model,
      ...blank,
      session: [
        ...$.model.session.filter((entry) => !(entry.target === attempt.target && dayOf(entry.at) === dayOf(attempt.at))),
        attempt
      ],
      status: `Today’s result is ${attempt.outcome.toLowerCase()}.`
    }),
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
    const items = live(h.props.records, h.props.dreams)
    const targets = items.filter(isTarget).sort((a, b) => a.at - b.at)
    // Today's writes stand in for their older copies until the records catch up.
    const written = new Set(m.session.map((entry) => entry.id))
    const attempts: ReadonlyArray<TrainingItem> = [
      ...items.filter((item) => isAttempt(item) && !written.has(item.id)),
      ...m.session.map((entry): TrainingItem => ({
        id: entry.id,
        kind: "practice",
        at: entry.at,
        updatedAt: entry.at,
        technique: "targets",
        outcome: entry.outcome,
        values: [`Target: ${entry.target}`]
      }))
    ]
    const today = dayOf(Date.now())
    const tally = (target: string): string =>
      results.map((result) => `${result} ${attempts.filter((a) => targetOf(a) === target && a.outcome === result).length}`).join(" · ")
    const current = (target: string): string | null =>
      attempts
        .filter((a) => targetOf(a) === target && dayOf(a.at) === today)
        .sort(newest)[0]?.outcome ?? null
    return h.div.class("ex").children(
      h.section.class("ex-card").children(
        h.h3.class("ex-title").children("Your targets"),
        h.p.class("ex-copy").children(
          "Pick a cue and decide what to remember. Mark the result once a day. You can revise it at any time."
        ),
        targets.length === 0 && h.p.class("ex-copy").children("For example, when you see your hands, remember to count your fingers."),
        targets.map((target) => {
          const name = target.outcome ?? ""
          const result = current(target.id)
          return h.article.key(target.id).class("ex-target").children(
            h.h4.class("ex-name").children(name),
            h.p.class("ex-copy").children(target.values?.[0] ?? ""),
            h.p.class("ex-tally").children(`All time: ${tally(target.id)}`),
            h.div.class("ex-row").attr("role", "group").attr("aria-label", `Result today for ${name}`).children(
              results.map((option) =>
                Button(h, {
                  variant: result === option ? "primary" : "ghost",
                  size: "sm",
                  disabled: m.busy,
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
}).pipe(Component.provide(saveLayer))
