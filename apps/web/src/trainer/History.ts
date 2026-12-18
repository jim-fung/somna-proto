import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TextArea } from "../../../../packages/ui/src/index.ts"
import {
  Technique, TrainingItem, TrainingRecord, answerId, isInvitation, removedItem
} from "../../../../packages/domain/src/training.ts"
import { Dream, headingOf } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import { liveItems, localInput, SaveTraining, stamp } from "./Data.ts"
import { library } from "./Lessons.ts"

const Message = UiSchema.TaggedEnum({
  Edit: { item: TrainingItem }, Note: { value: Schema.String }, Outcome: { value: Schema.String },
  Time: { value: Schema.String }, Detail: { index: Schema.Number, value: Schema.String },
  Filter: { technique: Schema.NullOr(Technique) },
  Clear: { id: Schema.String }, Cancel: {},
  Keep: { item: TrainingItem, resolve: Schema.Boolean },
  /** For two dreams' answers that an earlier version stored as rival versions of one record. */
  KeepBoth: { item: TrainingItem, conflict: TrainingItem },
  Saved: {}, Failed: {}
})

const blank = { edit: null, clear: null, note: "", outcome: "", at: "", details: [], busy: false, status: "" }
const summary = (item: TrainingItem) => item.deleted ? "Cleared" :
  [item.kind, item.technique && library[item.technique].title,
    isInvitation(item) ? "question offered for this dream" : item.outcome, item.frequency,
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
    // Each dream gets its own answer. The record keeps the first version, and the second moves
    // to an id of its own, so neither dream loses what was answered.
    KeepBoth: ($, { item, conflict }) => {
      if ($.model.busy) return $.model
      const current = $.props.records.find(r => r.item.id === item.id)
      if (!current || current.conflict?.updatedAt !== conflict.updatedAt || conflict.dreamId === undefined) {
        return $.evolve({ ...blank, status: "This record changed. Open it again to review." })
      }
      const now = Date.now()
      return $.evolve({ busy: true, status: "" }).run(SaveTraining.make({
        ownerId: $.props.ownerId, resolve: true,
        items: [{ ...item, updatedAt: now }, { ...conflict, id: answerId(item.id.split(":")[1] ?? "", conflict.dreamId), updatedAt: now }]
      }))
    },
    Saved: ($) => $.evolve({ ...blank, status: "Updated on this device." }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn’t save. Please try again." })
  },
  view: (h, m) => {
    const { dreams, records } = h.props
    // Invitations and offers are not answers: they only record that a question was shown.
    const entries = liveItems(records, dreams).filter(i => i.kind === "practice" || i.kind === "answer" && !isInvitation(i) && i.outcome !== "offered")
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
      unresolved.map(({ item, conflict: other }) => {
        const invitations = isInvitation(item) && isInvitation(other!)
        const question = item.id.split(":")[1] ?? ""
        // Two dreams answered under one id, as earlier versions could store it.
        const twoDreams = !invitations && item.kind === "answer" && other!.kind === "answer" &&
          item.dreamId !== undefined && other!.dreamId !== undefined && item.dreamId !== other!.dreamId
        // The second dream has no answer of its own for this question yet.
        const canSeparate = twoDreams && !records.some(r => !r.item.deleted && r.item.kind === "answer" &&
          r.item.id === answerId(question, other!.dreamId as string))
        return h.section.key(item.id).class("tr-card").children(
          h.h3.children(twoDreams ? "Two dreams answered under one record" : invitations ? "Two dreams were asked first" : "Choose between two changes"),
          h.p.class("tr-note").children(twoDreams
            ? "This record is left out of comparisons while you decide. Keeping both gives each dream its own answer."
            : invitations
              ? "Choose which dream was asked first in that sleep. Both dreams keep the answers they gave."
              : "This record is left out of comparisons while you decide."),
          canSeparate && h.div.class("tr-entry").children(
            h.p.children("Keep both answers"),
            Button(h, { size: "sm", variant: "primary", disabled: m.busy, onPress: Message.KeepBoth({ item, conflict: other! }) })
              .children("Keep both answers")
          ),
          [item, other!].map((choice, index) => h.div.class("tr-entry").children(
            h.p.children(stamp(choice.updatedAt), " · ", summary(choice)), link(choice),
            save(choice, true, twoDreams && !canSeparate ? (index ? "Discard the second answer" : "Discard the first answer") : index ? "Keep second version" : "Keep first version")
          ))
        )
      }),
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
            h.input.class("mn-input").attr("type", "datetime-local").value(m.at).on("input", ({ value }) => Message.Time({ value }))),
          h.label.class("mn-field").children(h.span.class("mn-label").children("Outcome"),
            h.input.class("mn-input").attr("maxlength", "160").value(m.outcome).on("input", ({ value }) => Message.Outcome({ value }))),
          m.details.map((detail,index) => h.label.class("mn-field").children(h.span.class("mn-label").children("Detail " + (index + 1)),
            h.input.class("mn-input").attr("maxlength", "240").value(detail).on("input", ({ value }) => Message.Detail({ index, value })))),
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
