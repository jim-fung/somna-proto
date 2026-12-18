import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { Technique, techniques } from "../../../../packages/domain/src/training.ts"
import { Dream, headingOf } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { ListTraining, stamp } from "./Data.ts"
import { library } from "./Lessons.ts"
import { targetSession } from "./TargetProgress.ts"
import { observePractice, type Observation } from "./Observations.ts"

const Measure = Schema.Literals(["lucid", "signs", "tag"])
const Pick = UiSchema.TaggedEnum({ Technique: { technique: Technique }, Measure: { measure: Measure } })

export const Comparisons = Html.component({
  name: "TrainerComparisons",
  props: Schema.Struct({
    ownerId: Schema.String, all: Schema.Array(Dream), matching: Schema.Array(Dream), tag: Schema.NullOr(Schema.String),
    /** Dreams in this journal that exist only on this phone, already left out of `all` and `matching`. */
    excluded: Schema.Number
  }),
  model: Schema.Struct({ technique: Technique, measure: Measure }),
  message: Pick, restore: false,
  reads: { preferences: PreferencesProvider },
  queries: { records: { query: ListTraining, args: ({ props }) => ({ ownerId: props.ownerId, attempt: 0 }) } }
}).make({
  init: () => ({ technique: "wbtb", measure: "lucid" }),
  update: {
    Technique: ($, { technique }) => $.evolve({ technique }),
    Measure: ($, { measure }) => $.evolve({ measure })
  },
  view: (h, model) => {
    const { records } = h.queries
    if (!AsyncResult.isSuccess(records)) return h.p.class("tr-note").children(
      AsyncResult.isFailure(records) ? "Practice history unavailable on this device." : "Reading practice…")
    if (!records.value.some(r => !r.item.deleted && (r.item.kind === "practice" || r.item.kind === "routine")))
      return h.span.attr("hidden","")
    const { all, matching, tag } = h.props
    const measure = model.measure === "tag" && !tag ? "lucid" : model.measure
    const result = observePractice(all, matching, records.value, h.reads.preferences.prefs.sleep, model.technique, measure, tag)
    const cohort = (title: string, rows: Observation[]) => {
      const total = rows.filter(r => r.response === "yes" || r.response === "no").length
      const yes = rows.filter(r => r.response === "yes").length
      return h.details.class("tr-entry").children(
        h.summary.children(title, " · ", String(rows.length), rows.length === 1 ? " dream" : " dreams",
          h.p.class("tr-note").children(total === 0 ? "Share unavailable" : yes + "/" + total + " · " + Math.round(100 * yes / total) + "%",
            " · " + (rows.length - total) + " unanswered")),
        rows.map(({ dream, group, earlier, response, signs }) => h.div.class("tr-entry").key(dream.id).children(
          h.a.class("quiet-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } })).children(headingOf(dream)),
          h.small.children(stamp(dream.createdAt), " · ", response === "skip" ? "skipped" : response, signs.length > 0 && " · " + signs.join(" · ")),
          h.small.children("Sleep starting ", stamp(group.start), group.note && " · " + group.note),
          earlier.map(event => {
            const linked = event.dreamId && all.find(d => d.id === event.dreamId)
            return h.small.key(event.id).children(library[model.technique].title, " · ", stamp(event.at),
              event.technique === "targets" && (targetSession(event) ? " · Confirmed session" : " · Individual attempt"),
              event.outcome && " · " + event.outcome,
              linked && h.a.class("quiet-link").attr("href", AppRoute.Dream.href({ params: { id: linked.id } })).children("Linked dream · ", headingOf(linked)))
          })
        ))
      )
    }
    return h.section.class("tr-card").children(
      h.h2.class("tr-title").children("Practice and dreams"),
      h.p.class("tr-note").children("Compare dreams after a recorded practice with dreams that had no earlier practice of that technique in the same sleep session."),
      h.div.class("tr-actions").attr("role","group").attr("aria-label","Practice to compare").children(
        techniques.map(t => Button(h, { size: "sm", variant: t === model.technique ? "primary" : "ghost", onPress: Pick.Technique({ technique: t }) })
          .children(library[t].title))
      ),
      model.technique === "targets" && h.p.class("tr-note").children(
        "Each confirmed target session counts once. Pending and undecided cues stay outside its score. Older individual attempts count separately."),
      h.h3.children("What to count"),
      h.div.class("tr-actions").children(
        (["lucid", "signs", "tag"] as const).map(key => (key !== "tag" || tag !== null) &&
          Button(h, { size: "sm", variant: measure === key ? "primary" : "tonal", onPress: Pick.Measure({ measure: key }) })
            .children(key === "lucid" ? "Lucid dreams" : key === "signs" ? "Noticed a sign" : tag))
      ),
      h.p.class("tr-note").children(result.sessions + (result.sessions === 1 ? " sleep session · " : " sleep sessions · "),
        result.practiceCount + (result.practiceCount === 1 ? " earlier practice · " : " distinct earlier practices · "),
        result.outside + (result.outside === 1 ? " dream outside sleep sessions" : " dreams outside sleep sessions")),
      cohort("After practice", result.earlier),
      cohort("No earlier practice recorded", result.other),

      (h.props.excluded > 0 || result.localOnly > 0) && h.p.class("tr-note").attr("role", "status").children(
        h.props.excluded + result.localOnly + " " + ((h.props.excluded + result.localOnly) === 1 ? "dream is" : "dreams are"),
        " kept only on this phone and excluded from comparisons across your journal."),
      h.p.class("tr-note").children(measure === "tag" ? "The share counts dreams with the selected tag." :
        "Only Yes and No count towards the share. Skipped, cleared and missing answers are unanswered.",
        " Each dream counts once. These observations cannot establish cause and effect."),
      h.a.class("quiet-link").attr("href", AppRoute.Trainer.href()).children("Review sleep and practice in Trainer")
    )
  }
})
