import { Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TagGroup } from "../../../../packages/ui/src/index.ts"
import {
  answerId, invitationId, invited, isInvitation, techniques, TrainingItem, type Technique
} from "../../../../packages/domain/src/training.ts"
import { Dream } from "../domain/Dream.ts"
import { DreamTimes } from "../journal/Queries.ts"
import { AppRoute } from "../routes.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { ListTraining, liveItems, SaveTraining } from "./Data.ts"
import { library, signs } from "./Lessons.ts"
import { sleepGroups } from "./Sleep.ts"

const Message = UiSchema.TaggedEnum({
  Offered: {}, Open: {}, Answer: { outcome: Schema.String, values: Schema.Array(Schema.String) },
  Saved: {}, Failed: {}
})

// A question is offered when it is shown. Only a deliberate response can
// become evidence. Each dream's answer has an id of its own. A session's one
// invitation is a separate record, so two phones can answer two dreams of the
// same sleep without writing over each other.
const Question = Html.component({
  name: "TrainerQuestion",
  props: Schema.Struct({
    ownerId: Schema.String, item: TrainingItem, prompt: Schema.String, auto: Schema.Boolean,
    exists: Schema.Boolean, classify: Schema.Boolean,
    /** The session's invitation, written when this dream is the first to be shown the question. */
    invitation: Schema.NullOr(TrainingItem)
  }),
  model: Schema.Struct({ expanded: Schema.Boolean, busy: Schema.Boolean, error: Schema.Boolean }),
  message: Message, restore: false
}).make({
  init: () => ({ expanded: false, busy: false, error: false }),
  update: {
    Offered: ($) => {
      if (!$.props.auto || $.props.exists || $.model.busy) return $.model
      return $.evolve({ busy: true }).run(SaveTraining.make({
        ownerId: $.props.ownerId, resolve: false,
        items: [...($.props.invitation ? [$.props.invitation] : []), { ...$.props.item, outcome: "offered", updatedAt: Date.now() }]
      }))
    },
    Open: ($) => $.evolve({ expanded: true }),
    Answer: ($, { outcome, values }) => $.model.busy ? $.model : $.evolve({ busy: true, error: false }).run(
      SaveTraining.make({ ownerId: $.props.ownerId, resolve: false,
        items: [...($.props.invitation ? [$.props.invitation] : []), { ...$.props.item, outcome, values, updatedAt: Date.now() }] })
    ),
    Saved: ($) => $.evolve({ busy: false, expanded: false, error: false }),
    Failed: ($) => $.evolve({ busy: false, error: true, expanded: true })
  },
  subscriptions: () => [Subscription.make("offer", Stream.make(Message.Offered()))],
  view: (h, m) => {
    const { item, prompt, auto, classify } = h.props
    const response = item.outcome
    const answered = response === "yes" || response === "no"
    const visible = m.expanded || auto && (!response || response === "offered")
    const answer = (outcome: string, label: string) => Button(h, { size: "sm", disabled: m.busy,
      variant: outcome === "skip" ? "ghost" : "tonal", onPress: Message.Answer({ outcome, values: [] }) }).children(label)
    const result = response === "skip" ? "Skipped" : response === "cleared" ? "Cleared" : response === "yes" ? "Yes" : "No"
    return h.div.class("tr-entry").children(
      h.p.children(prompt),
      m.error && h.p.attr("role","alert").children("Couldn’t save your answer. Try again."),
      h.div.class("tr-actions").children(
        visible ? [answer("yes", "Yes"), answer("no", "No"), !answered && answer("skip", "Skip")] : [
          (answered || response === "skip" || response === "cleared") && h.strong.children(result),
          Button(h, { variant: "quiet", size: "sm", disabled: m.busy, onPress: Message.Open() })
            .children(answered ? "Change answer" : "Answer")
        ],
        (answered || response === "skip") && answer("cleared", "Clear answer")
      ),
      classify && response === "yes" && h.div.class("tr-stack").children(
        h.p.class("tr-note").children("Which kinds of sign? Choose any that fit."),
        TagGroup(h, { key: "kinds", items: signs, label: "Dream sign categories", value: item.values ?? [],
          onToggle: values => Message.Answer({ outcome: "yes", values }) })
      )
    )
  }
})

export const Questions = Html.component({
  name: "LogbookQuestions",
  props: Schema.Struct({ ownerId: Schema.String, dream: Dream }),
  model: Schema.Null, message: Schema.Never, restore: false,
  reads: { preferences: PreferencesProvider },
  queries: {
    training: { query: ListTraining, args: ({ props }) => ({ ownerId: props.ownerId, attempt: 0 }) },
    journal: {
      query: DreamTimes,
      args: ({ props, queries }) => AsyncResult.isSuccess(queries.training) &&
        queries.training.value.some(r => !r.conflict && !r.item.deleted && r.item.kind === "routine" && r.item.enabled)
        ? { ownerId: props.ownerId } : undefined
    }
  }
}).make({
  init: () => null,
  update: $ => $.model,
  view: h => {
    const { training, journal } = h.queries
    const { ownerId, dream } = h.props
    if (!AsyncResult.isSuccess(training) || !AsyncResult.isSuccess(journal)) return h.span.attr("hidden","")
    const dreams = journal.value
    if (!dreams.some(d => d.id === dream.id)) return h.span.attr("hidden","")
    const records = training.value
    const items = liveItems(records, dreams)
    const active = techniques.filter(t => items.some(i => i.id === "routine:" + t && i.enabled))
    if (active.length === 0) return h.span.attr("hidden","")
    const session = sleepGroups(dreams, items, h.reads.preferences.prefs.sleep).find(g => g.dreamIds.includes(dream.id))
    // The dream that holds a session's invitation, or null while the invitation is free.
    const invitedDream = (question: string): string | null => {
      const claim = session && records.find(r => r.item.id === invitationId(question, session.id) && !r.item.deleted)
      return claim ? claim.item.dreamId ?? null : null
    }
    const question = (technique: Technique, lucid = false) => {
      const routine = items.find(i => i.id === "routine:" + technique)!
      const frequency = lucid ? "manual" : routine.frequency ?? "manual"
      const slug = lucid ? "lucid" : technique
      const prefix = "answer:" + slug + ":"
      // This dream's answer, wherever an earlier version kept it.
      const match = records.find(r => !r.item.deleted && r.item.kind === "answer" &&
        r.item.dreamId === dream.id && r.item.id.startsWith(prefix) && !isInvitation(r.item))
      const id = match?.item.id ?? answerId(slug, dream.id)
      const holder = invitedDream(slug)
      if (match?.conflict || records.some(r => r.item.id === id && r.conflict) ||
        records.some(r => r.conflict && r.conflict.kind === "answer" && r.conflict.id.startsWith(prefix) && r.conflict.dreamId === dream.id)) {
        return h.a.class("quiet-link").attr("href", AppRoute.Trainer.href()).children("Two answers need review in Trainer history")
      }
      const first = frequency === "session" && session ? holder === null || holder === dream.id : false
      const invitation = frequency === "session" && session && holder === null
        ? { id: invitationId(slug, session.id), kind: "answer" as const, technique, frequency: "session" as const, dreamId: dream.id,
          sessionId: session.id, at: dream.createdAt, updatedAt: dream.createdAt, outcome: invited }
        : null
      const auto = frequency === "dream" || first
      const item: TrainingItem = match?.item ?? {
        id, kind: "answer", technique, frequency, dreamId: dream.id, at: dream.createdAt, updatedAt: dream.createdAt,
        ...(session ? { sessionId: session.id } : {})
      }
      return Question(h, { key: id, props: { ownerId, auto, item, exists: !!match, invitation, classify: !lucid && technique === "signs",
        prompt: lucid ? "Did you know you were dreaming?" : library[technique].question } })
    }
    // Shown without asking: every dream, or the first dream of the sleep to be shown a question.
    // A dream that arrives late, after another took the session's invitation, is only asked on request.
    const automatic = active.filter(t => {
      const freq = items.find(i => i.id === "routine:" + t)?.frequency
      if (freq === "dream") return true
      if (freq !== "session" || !session) return false
      const holder = invitedDream(t)
      return holder === null || holder === dream.id
    })
    return h.section.class("tr-card tr-questions").children(
      h.h2.class("tr-title").children("Lucid dreaming"),
      h.p.class("tr-note").children("Optional. Skipping leaves the question unanswered."),
      automatic.map(t => question(t)),
      h.details.children(h.summary.children("More questions for this dream"),
        active.filter(t => !automatic.includes(t)).map(t => question(t)), question(active[0], true))
    )
  }
})
