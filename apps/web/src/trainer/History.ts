import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TextArea } from "../../../../packages/ui/src/index.ts"
import { Technique, TrainingItem, TrainingRecord, removedItem } from "../../../../packages/domain/src/training.ts"
import { Dream, headingOf } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import { liveItems, localInput, SaveTraining, stamp } from "./Data.ts"
import { library } from "./Lessons.ts"

const Message = UiSchema.TaggedEnum({
  Edit: { item: TrainingItem }, Note: { value: Schema.String }, Outcome: { value: Schema.String },
  Time: { value: Schema.String }, Detail: { index: Schema.Number, value: Schema.String },
  Filter: { technique: Schema.NullOr(Technique) },
  Clear: { id: Schema.String }, Cancel: {},
  Keep: { item: TrainingItem, resolve: Schema.Boolean }, Saved: {}, Failed: {}
})

const blank = { edit: null, clear: null, note: "", outcome: "", at: "", details: [], busy: false, status: "" }
const summary = (item: TrainingItem) => item.deleted ? "Cleared" :
  [item.kind, item.technique && library[item.technique].title, item.outcome, item.frequency,
    item.enabled === false ? "Off" : item.enabled ? "On" : null, item.note, ...item.values ?? []].filter(Boolean).join(" · ")

export const History = Html.component({
  name: "PracticeHistory",
  props: Schema.Struct({ ownerId: Schema.String, records: Schema.Array(TrainingRecord), dreams: Schema.Array(Dream) }),
  model: Schema.Struct({
    edit: Schema.NullOr(TrainingItem), clear: Schema.NullOr(Schema.String),
    outcome: Schema.String, note: Schema.String, at: Schema.String, details: Schema.Array(Schema.String),
    busy: Schema.Boolean, status: Schema.String, filter: Schema.NullOr(Technique)
  }),
  message: Message, restore: false
}).make({
  init: () => ({ ...blank, filter: null }),
  update: {
    Edit: ($, { item }) => $.evolve({ ...blank, edit: item, outcome: item.outcome ?? "", note: item.note ?? "",
      at: localInput(item.at), details: item.values ?? [] }),
    Note: ($, { value }) => $.evolve({ note: value }),
    Outcome: ($, { value }) => $.evolve({ outcome: value }),
    Detail: ($, { index, value }) => $.evolve({ details: $.model.details.map((v, i) => i === index ? value : v) }),
    Time: ($, { value }) => $.evolve({ at: value }),
    Filter: ($, { technique }) => $.evolve({ ...blank, filter: technique }),
    Clear: ($, { id }) => $.evolve({ ...blank, clear: id }),
    Cancel: ($) => $.evolve(blank),
    Keep: ($, { item, resolve }) => {
      if ($.model.busy) return $.model
      const now = Date.now()
      const current = $.props.records.find(r => r.item.id === item.id)
      if (!current || Boolean(current.conflict) !== resolve || ($.model.edit && $.model.edit.updatedAt !== current.item.updatedAt))
        return $.evolve({ ...blank, status: "This record changed. Open it again to review." })
      if ($.model.edit && (!Number.isFinite(item.at) || item.at < 0 || item.at > now || !item.outcome?.trim()))
        return $.evolve({ status: "Add an outcome and a valid time up to now." })
      return $.evolve({ busy: true, status: "" }).run(SaveTraining.make({
        ownerId: $.props.ownerId, items: [{ ...item, updatedAt: now }], resolve
      }))
    },
    Saved: ($) => $.evolve({ ...blank, status: "Updated on this device." }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn’t save. Please try again." })
  },
  view: (h, m) => {
    const { dreams, records } = h.props
    const entries = liveItems(records, dreams).filter(i => i.kind === "practice" || i.kind === "answer" && i.outcome !== "offered")
      .sort((a,b) => b.at - a.at)
    const unresolved = records.filter(r => r.conflict && r.item.kind !== "tags")
    const filtered = m.filter ? entries.filter(i => i.technique === m.filter) : entries
    const link = (i: TrainingItem) => {
      const dream = dreams.find(d => d.id === i.dreamId)
      return dream && h.a.class("quiet-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } })).children(headingOf(dream))
    }
    const save = (item: TrainingItem, resolve: boolean, label: string) =>
      Button(h, { size: "sm", variant: item.deleted ? "danger" : "primary", disabled: m.busy,
        onPress: Message.Keep({ item, resolve }) }).children(label)
    const cancel = () => Button(h, { size: "sm", variant: "ghost", disabled: m.busy, onPress: Message.Cancel() }).children("Cancel")
    return h.div.class("tr-stack").children(
      h.h2.class("tr-title").children("Practice history"),
      m.status && h.p.attr("role", "status").children(m.status),
      unresolved.map(({ item, conflict }) => h.section.key(item.id).class("tr-card").children(
        h.h3.children("Choose between two changes"),
        h.p.class("tr-note").children("This record is left out of comparisons while you decide."),
        [item, conflict!].map((choice, index) => h.div.class("tr-entry").children(
          h.p.children(stamp(choice.updatedAt), " · ", summary(choice)), link(choice),
          save(choice, true, index ? "Keep second version" : "Keep first version")
        ))
      )),
      h.div.class("tr-actions").children(
        Array.from(new Set([null, ...entries.map(i => i.technique ?? null)])).map(t =>
          Button(h, { size: "sm", variant: m.filter === t ? "primary" : "ghost", disabled: m.busy,
            onPress: Message.Filter({ technique: t }) }).children(t ? library[t].title : "All techniques"))
      ),
      !filtered.length && h.p.class("tr-note").children("Exercises and Logbook answers will appear here. Reading a lesson adds nothing to your history."),
      filtered.map(i => h.article.key(i.id).class("tr-card").children(
        h.p.class("tr-eyebrow").children(i.kind === "answer" ? "Logbook" : "Practice", " · ", stamp(i.at)),
        h.h3.children(i.id.startsWith("answer:lucid:") ? "Lucidity" : i.technique ? library[i.technique].title : "Practice"),
        link(i),
        m.edit?.id === i.id ? h.div.class("tr-stack").children(
          h.label.class("mn-field").children(h.span.class("mn-label").children("When you practised"),
            h.input.class("mn-input").attrs({ type: "datetime-local", value: m.at }).on("input", ({ value }) => Message.Time({ value }))),
          h.label.class("mn-field").children(h.span.class("mn-label").children("Outcome"),
            h.input.class("mn-input").attrs({ value: m.outcome, maxlength: "160" }).on("input", ({ value }) => Message.Outcome({ value }))),
          m.details.map((detail,index) => h.label.class("mn-field").children(h.span.class("mn-label").children("Detail " + (index + 1)),
            h.input.class("mn-input").attrs({ value: detail, maxlength: "240" }).on("input", ({ value }) => Message.Detail({ index, value })))),
          TextArea(h, { key: "note", label: "Notes", value: m.note, rows: 3, error: null, maxlength: 4000, onUpdate: value => Message.Note({ value }) }),
          h.div.class("tr-actions").children(save({ ...m.edit, note: m.note.trim(), outcome: m.outcome.trim(), values: m.details,
            at: m.at === localInput(m.edit.at) ? m.edit.at : new Date(m.at).getTime() }, false, "Save changes"), cancel())
        ) : h.div.class("tr-stack").children(
          h.p.children(i.outcome === "skip" ? "Skipped" : i.outcome === "cleared" ? "Answer cleared" : i.outcome ?? "Recorded"),
          i.values?.length ? h.p.class("tr-note").children(i.values.join(" · ")) : null,
          i.note && h.p.children(i.note),
          m.clear === i.id ? h.div.class("tr-actions").children(
            h.p.children("Remove this practice from history and comparisons?"), save(removedItem(i), false, "Remove practice"), cancel()
          ) : i.kind === "practice" && h.div.class("tr-actions").children(
            Button(h, { size: "sm", disabled: m.busy, onPress: Message.Edit({ item: i }) }).children("Edit practice"),
            Button(h, { variant: "quiet", size: "sm", disabled: m.busy, onPress: Message.Clear({ id: i.id }) }).children("Remove")
          )
        )
      )),
      h.a.class("quiet-link").attr("href", AppRoute.Patterns.href()).children("See your practice in Patterns")
    )
  }
})
