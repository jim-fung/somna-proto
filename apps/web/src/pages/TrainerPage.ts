import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, Theme } from "../../../../packages/ui/src/index.ts"
import { Frequency, Technique, techniques, type TrainingItem } from "../../../../packages/domain/src/training.ts"
import { ListDreams } from "../journal/Status.ts"
import { ListTraining, ReadClock, SaveTraining } from "../trainer/Data.ts"
import { Exercises } from "../trainer/Exercises.ts"
import { History } from "../trainer/History.ts"
import { Sessions } from "../trainer/Sessions.ts"
import { Timing } from "../trainer/Timing.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { book, chapters, edition, library, wbtbStudy } from "../trainer/Lessons.ts"

const panels = ["Library", "History", "Sleep", "Timing"] as const
const Panel = Schema.Literals(panels)
const routineFields = { technique: Technique, enabled: Schema.Boolean, frequency: Frequency }
const Message = UiSchema.TaggedEnum({
  Open: { panel: Panel }, Read: { technique: Schema.NullOr(Technique) },
  Routine: routineFields,
  RoutineReady: { ...routineFields, at: Schema.Number },
  Saved: {}, Failed: {}, Retry: {}
})
const frequencies = [
  { value: "manual", label: "Only when I ask" },
  { value: "dream", label: "Every dream" },
  { value: "session", label: "Once per sleep session" }
] as const

export const TrainerPage = Html.component({
  name: "TrainerPage",
  props: Schema.Struct({ ownerId: Schema.String, theme: Theme }),
  model: Schema.Struct({
    selected: Schema.NullOr(Technique), panel: Panel, busy: Schema.Boolean, status: Schema.String, attempt: Schema.Number
  }),
  message: Message, restore: false,
  reads: { preferences: PreferencesProvider },
  queries: {
    journal: { query: ListDreams, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) },
    training: { query: ListTraining, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) }
  }
}).make({
  init: () => ({ panel: "Library", selected: null, busy: false, status: "", attempt: 0 }),
  update: {
    Open: ($, { panel }) => $.evolve({ panel, selected: null, status: "" }),
    Read: ($, { technique }) => $.evolve({ selected: technique, status: "" }),
    Routine: ($, { technique, enabled, frequency }) => {
      if ($.model.busy) return $.model
      return $.evolve({ busy: true, status: "" }).run(ReadClock.make().pipe(
        Command.map(at => Message.RoutineReady({ technique, enabled, frequency, at }))
      ))
    },
    RoutineReady: ($, { technique, enabled, frequency, at }) => {
      if (!$.model.busy) return $.model
      const item: TrainingItem = { kind: "routine", id: "routine:" + technique, technique, enabled, frequency, at, updatedAt: at }
      return $.run(SaveTraining.make({ ownerId: $.props.ownerId, items: [item], resolve: false }))
    },
    Saved: ($) => $.evolve({ busy: false, status: "Routine saved on this device." }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn’t save. Please try again." }),
    Retry: ($) => $.evolve({ attempt: n => n + 1 })
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Lucid Dreaming Trainer")],
  view: (h, m) => {
    const { journal, training } = h.queries
    const { ownerId } = h.props
    const content = () => {
      if (AsyncResult.isFailure(training) || AsyncResult.isFailure(journal)) return h.div.class("tr-card").children(
        h.p.children("Couldn’t open practice on this device."), Button(h, { onPress: Message.Retry() }).children("Try again"))
      if (!AsyncResult.isSuccess(training) || !AsyncResult.isSuccess(journal)) return h.p.attr("role", "status").children("Opening your routine…")
      const records = training.value
      const dreams = journal.value.filter(d => d.text || d.tags.length || d.voice)
      const common = { ownerId, records, dreams }
      const conflicts = records.filter(r => r.conflict && r.item.kind !== "tags").length
      const routine = (t: Technique) => records.find(r => !r.conflict && !r.item.deleted && r.item.id === "routine:" + t)?.item
      if (m.panel === "History") return History(h, { key: "history", props: common })
      if (m.panel === "Timing") return Timing(h, { key: "timing", props: { ownerId, records } })
      if (m.panel === "Sleep") return Sessions(h, {
        key: "sleep", props: { ...common, hours: h.reads.preferences.prefs.sleep }
      })
      const selected = m.selected
      if (!selected) return h.div.class("tr-stack").children(
        conflicts > 0 && Button(h, { onPress: Message.Open({ panel: "History" }) }).children("Review competing changes · ", String(conflicts)),
        h.p.class("tr-note").children("Choose a lesson to begin. Add techniques to your routine when you like. Questions in your Logbook are optional."),
        techniques.map((t, i) => {
          const lesson = library[t]
          const setting = routine(t)
          return h.button.key(t).class("tr-lesson").attrs({ type: "button" }).on("click", Message.Read({ technique: t })).children(
            h.span.class("tr-num").children("0" + (i + 1)),
            h.span.class("tr-copy").children(h.strong.children(lesson.title), h.span.children(lesson.idea),
              setting && h.small.children(setting.enabled ? "In your routine" : "Paused")),
            h.span.attr("aria-hidden", "true").children("›"))
        }),
        h.p.class("tr-note").children("Take breaks whenever you like. If practice interferes with rest, pause it.")
      )
      const lesson = library[selected]
      const setting = routine(selected)
      const frequency = setting?.frequency ?? "manual"
      const enabled = !!setting?.enabled
      const choose = (active: boolean, value: Frequency) => Message.Routine({ technique: selected, enabled: active, frequency: value })
      const source = (url: string, label: string) => h.a.class("quiet-link")
        .attrs({ href: url, rel: "noreferrer noopener", target: "_blank" }).children(label)
      return h.div.class("tr-stack").children(
        h.section.class("tr-card").children(
          h.h2.class("tr-title").children(lesson.title),
          h.p.class("tr-intro").children(lesson.instruction),
          h.details.children(h.summary.children("Reading reference"),
            lesson.chapter ? h.p.class("tr-note").children(book, " ", source(chapters, "Chapter " + lesson.chapter), " · ", source(edition, "Edition"))
              : h.p.class("tr-note").children(source(wbtbStudy, "Erlacher & Stumbrys (2020)"), " · Wake Back to Bed study, Frontiers in Psychology 11, 1383.")),
          Button(h, { disabled: m.busy, variant: enabled ? "ghost" : "primary", onPress: choose(!enabled, frequency) })
            .children(enabled ? "Pause this technique" : setting ? "Resume this technique" : "Add to my routine"),
          enabled && h.div.class("tr-stack").children(
            h.h3.children("Logbook questions"),
            h.p.class("tr-note").children(lesson.question),
            ChoiceGroup(h, { key: "frequency-" + selected, label: "When to ask", value: frequency, items: frequencies,
              onPicked: value => choose(true, Schema.decodeUnknownSync(Frequency)(value)) })
          ),
          m.status && h.p.class("tr-note").attr("role", "status").children(m.status)
        ),
        enabled && Exercises(h, { key: "exercise-" + selected, props: { ...common, technique: selected } }),
        Button(h, { variant: "ghost", onPress: Message.Read({ technique: null }) }).children("All techniques")
      )
    }
    return h.div.class("page").children(
      h.header.class("page-head").children(h.h1.class("page-title").children("Lucid Dreaming Trainer")),
      h.div.class("page-body tr-stack").children(
        h.div.class("tr-actions").attr("role","group").attr("aria-label","Trainer sections").children(
          panels.map(panel => Button(h, { onPress: Message.Open({ panel }), variant: panel === m.panel ? "primary" : "ghost", size: "sm" }).children(panel))
        ),
        content()
      )
    )
  }
}).pipe(Component.provide(ReadClock.layer))
