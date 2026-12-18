import { Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, TextArea } from "../../../../packages/ui/src/index.ts"
import {
  Technique, TrainingItem, TrainingRecord, answerId, isInvitation, removedItem, unlinkDream
} from "../../../../packages/domain/src/training.ts"
import { Dream, headingOf } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import { ReadClock, SaveTraining, liveItems, localInput, stamp } from "./Data.ts"
import { library } from "./Lessons.ts"
import { choices, decodeMark, describeMark, encodeMark, targetScore, targetSession } from "./TargetProgress.ts"
import { duration, fromInput, minutes } from "./tools/Shared.ts"

const Message = UiSchema.TaggedEnum({
  Edit: { item: TrainingItem }, Note: { value: Schema.String }, Outcome: { value: Schema.String },
  Time: { value: Schema.String }, ReturnTime: { value: Schema.String }, Detail: { index: Schema.Number, value: Schema.String },
  Filter: { technique: Schema.NullOr(Technique) },
  Clear: { id: Schema.String }, Cancel: {},
  SaveEdit: {},
  /** A fresh moment from the command, for checking the edited times. */
  SaveReady: { now: Schema.Number },
  Keep: { item: TrainingItem, resolve: Schema.Boolean },
  /** For two dreams' answers that an earlier version stored as rival versions of one record. */
  KeepBoth: { item: TrainingItem, conflict: TrainingItem },
  Saved: {}, Failed: {}
})

const blank = { edit: null, clear: null, note: "", outcome: "", at: "", returned: "", details: [], busy: false, status: "" }
const details = (item: TrainingItem) => targetSession(item)
  ? item.values?.map(decodeMark).map(describeMark) ?? []
  : item.values ?? []
const summary = (item: TrainingItem) => item.deleted ? "Cleared" :
  [item.kind, item.technique && library[item.technique].title,
    isInvitation(item) ? "question offered for this dream" : item.outcome, item.frequency,
    item.enabled === false ? "Off" : item.enabled ? "On" : null, item.note, ...details(item)].filter(Boolean).join(" · ")

export const History = Html.component({
  name: "PracticeHistory",
  props: Schema.Struct({ ownerId: Schema.String, records: Schema.Array(TrainingRecord), dreams: Schema.Array(Dream) }),
  model: Schema.Struct({
    edit: Schema.NullOr(TrainingItem), clear: Schema.NullOr(Schema.String),
    outcome: Schema.String, note: Schema.String, at: Schema.String, returned: Schema.String, details: Schema.Array(Schema.String),
    busy: Schema.Boolean, status: Schema.String, filter: Schema.NullOr(Technique)
  }),
  message: Message, restore: false
}).make({
  init: () => ({ ...blank, filter: null }),
  update: {
    Edit: ($, { item }) => $.evolve({ ...blank, edit: item, outcome: item.outcome ?? "", note: item.note ?? "",
      at: localInput(item.at), returned: item.endAt ? localInput(item.endAt) : "", details: item.values ?? [] }),
    Note: ($, { value }) => $.evolve({ note: value }),
    Outcome: ($, { value }) => $.evolve({ outcome: value }),
    Detail: ($, { index, value }) => $.evolve({ details: $.model.details.map((v, i) => i === index ? value : v) }),
    Time: ($, { value }) => $.evolve({ at: value }),
    ReturnTime: ($, { value }) => $.evolve({ returned: value }),
    Filter: ($, { technique }) => $.evolve({ ...blank, filter: technique }),
    Clear: ($, { id }) => $.evolve({ ...blank, clear: id }),
    Cancel: ($) => $.evolve(blank),
    SaveEdit: ($) => {
      const m = $.model
      const edit = m.edit
      if (m.busy || !edit) return m
      return $.evolve({ busy: true, status: "" }).run(ReadClock.make().pipe(
        Command.map(now => Message.SaveReady({ now }))
      ))
    },
    SaveReady: ($, { now }) => {
      const m = $.model
      const edit = m.edit
      if (!m.busy || !edit) return m
      const current = $.props.records.find(r => r.item.id === edit.id)
      if (!current || current.conflict || current.item.updatedAt !== edit.updatedAt)
        return $.evolve({ ...blank, status: "This record changed. Open it again to review." })
      const at = m.at === localInput(edit.at) ? edit.at : fromInput(m.at)
      if (at === null || at < 0 || at > now || !m.outcome.trim())
        return $.evolve({ busy: false, status: "Add an outcome and a valid time up to now." })
      let item: TrainingItem = { ...edit, at, note: m.note.trim(), outcome: m.outcome.trim(), values: m.details, updatedAt: now }
      if (targetSession(edit)) {
        const score = targetScore(m.details.map(decodeMark))
        if (!score.total) return $.evolve({ busy: false, status: "Keep one scored cue or remove this practice from History." })
        item = { ...item, outcome: score.label }
      }
      if (edit.technique === "wbtb") {
        if ($.props.records.some(r => !r.item.deleted && r.item.kind === "practice" &&
          r.item.technique === "wbtb" && r.item.id !== edit.id && r.item.at === at))
          return $.evolve({ busy: false, status: "A waking is already recorded at this time." })
        if (edit.endAt !== undefined) {
          const endAt = fromInput(m.returned)
          if (endAt === null || endAt < at || endAt > now)
            return $.evolve({ busy: false, status: "Enter a return time between waking and now." })
          item = { ...item, endAt, values: [
            "Back in bed " + stamp(endAt), "Awake for " + duration(minutes(at, endAt)), ...m.details.slice(2)
          ] }
        }
      }
      return $.evolve({ busy: true, status: "" }).run(SaveTraining.make({ ownerId: $.props.ownerId, items: [item], resolve: false }))
    },
    Keep: ($, { item, resolve }) => {
      if ($.model.busy) return $.model
      const current = $.props.records.find(r => r.item.id === item.id)
      if (!current || Boolean(current.conflict) !== resolve ||
        (current.item.updatedAt !== item.updatedAt && current.conflict?.updatedAt !== item.updatedAt))
        return $.evolve({ ...blank, status: "This record changed. Open it again to review." })
      return $.evolve({ busy: true, status: "" }).run(SaveTraining.make({
        revise: true, ownerId: $.props.ownerId, items: [item], resolve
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
      return $.evolve({ busy: true, status: "" }).run(SaveTraining.make({
        revise: true, ownerId: $.props.ownerId, resolve: true,
        items: [item, { ...conflict, id: answerId(item.id.split(":")[1] ?? "", conflict.dreamId) }]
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
            save(choice, true, index ? "Keep second version" : "Keep first version")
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
        i.kind === "practice" && !i.dreamId ? h.small.children("Independent") : link(i),
        i.technique === "targets" && i.kind === "practice" && h.small.children(targetSession(i) ? "One confirmed target session" : "Individual target attempt"),
        m.edit?.id === i.id ? h.div.class("tr-stack").children(
          h.label.class("mn-field").children(h.span.class("mn-label").children("When you practised"),
            h.input.class("mn-input").attr("type", "datetime-local").value(m.at).on("input", ({ value }) => Message.Time({ value }))),
          i.technique === "wbtb" && i.endAt !== undefined && h.label.class("mn-field").children(
            h.span.class("mn-label").children("Back in bed"),
            h.input.class("mn-input").attr("type", "datetime-local").value(m.returned).on("input", ({ value }) => Message.ReturnTime({ value }))),
          targetSession(i)
            ? h.p.class("tr-note").children(targetScore(m.details.map(decodeMark)).label, " · Pending and undecided cues stay outside the score.")
            : h.label.class("mn-field").children(h.span.class("mn-label").children("Outcome"),
                h.input.class("mn-input").attr("maxlength", "160").value(m.outcome).on("input", ({ value }) => Message.Outcome({ value }))),
          m.details.map((detail,index) => {
            if (i.technique === "wbtb" && i.endAt !== undefined && index < 2) return null
            if (targetSession(i)) {
              const mark = decodeMark(detail)
              return ChoiceGroup(h, { key: mark.id, label: mark.name, value: mark.result, items: choices.map(value => ({ value, label: value })),
                onPicked: value => Message.Detail({ index, value: encodeMark({ ...mark, result: choices.find(c => c === value) ?? "Pending" }) }) })
            }
            return h.label.class("mn-field").children(h.span.class("mn-label").children("Detail " + (index + 1)),
              h.input.class("mn-input").attr("maxlength", "240").value(detail).on("input", ({ value }) => Message.Detail({ index, value })))
          }),
          TextArea(h, { key: "note", label: "Notes", value: m.note, rows: 3, error: null, maxlength: 4000, onUpdate: value => Message.Note({ value }) }),
          h.div.class("tr-actions").children(
            Button(h, { size: "sm", variant: "primary", disabled: m.busy, onPress: Message.SaveEdit() }).children("Save changes"), cancel())
        ) : h.div.class("tr-stack").children(
          h.p.children(i.outcome === "skip" ? "Skipped" : i.outcome === "cleared" ? "Answer cleared" : i.outcome ?? "Recorded"),
          i.values?.length ? h.p.class("tr-note").children(details(i).join(" · ")) : null,
          i.note && h.p.children(i.note),
          m.clear === i.id ? h.div.class("tr-actions").children(
            h.p.children("Remove this practice from history and comparisons?"), save(removedItem(i), false, "Remove practice"), cancel()
          ) : i.kind === "practice" && h.div.class("tr-actions").children(
            i.dreamId && save(unlinkDream(i), false, "Remove dream link"),
            Button(h, { size: "sm", disabled: m.busy, onPress: Message.Edit({ item: i }) }).children("Edit practice"),
            Button(h, { variant: "quiet", size: "sm", disabled: m.busy, onPress: Message.Clear({ id: i.id }) }).children("Remove")
          )
        )
      )),
      h.a.class("quiet-link").attr("href", AppRoute.Patterns.href()).children("See your practice in Patterns")
    )
  }
}).pipe(Component.provide(ReadClock.layer))
