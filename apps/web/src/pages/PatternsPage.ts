import { Effect, Layer, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { Reflection, Theme } from "../../../../packages/ui/src/index.ts"
import { formatMonth, type Dream } from "../domain/Dream.ts"
import { failureText, ListDreams } from "../journal/Status.ts"
import { AppRoute } from "../routes.ts"
import { analyse, hasContent, periodOf, periodText, type Analysis } from "../patterns/analysis.ts"
import { Comparisons } from "../trainer/Comparisons.ts"
import { Button } from "../../../../packages/ui/src/index.ts"
import { PatternsMemory } from "../patterns/memory.ts"
import { defaultSelection, PatternsMessage, Selection } from "../patterns/messages.ts"
import { sampleDreams } from "../patterns/samples.ts"
import {
  collectionSwitch,
  comparisonCard,
  filtersCard,
  mapCard,
  sourcesCard,
  tagsCard,
  timelineCard
} from "../patterns/view.ts"

const PatternsModel = Schema.Struct({ attempt: Schema.Number, selection: Selection })
type PatternsModel = typeof PatternsModel.Type

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

const toggle = (tags: ReadonlyArray<string>, tag: string): ReadonlyArray<string> =>
  tags.includes(tag) ? tags.filter((other) => other !== tag) : [...tags, tag]

/** Changes some choices and remembers them for the account. */
type UpdateSelection = Component.Update<PatternsModel, typeof PatternsMessage.Type, never, { readonly ownerId: string; readonly theme: Theme }>
const keep = ($: UpdateSelection, patch: Partial<Selection>) => {
  const selection: Selection = { ...$.model.selection, ...patch }
  return $.evolve({ selection }).run(RememberSelection.make({ ownerId: $.props.ownerId, selection }))
}

const nothingKept = (h: Html.H<typeof PatternsMessage.Type>, sample: boolean) =>
  h.div.class("empty").children(
    h.h2.class("empty-title").children(sample ? "The sample has no dreams" : "Nothing kept yet"),
    h.p.class("empty-text").children("There is nothing in this collection to look at.")
  )

/** Reads the account's remembered choices back when the page opens. */
class RestoreSelection extends Command.Service<RestoreSelection>()("somna/patterns/Restore", {
  args: { ownerId: Schema.String },
  success: PatternsMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const memory = yield* PatternsMemory
    return ({ ownerId }) => Effect.sync(() => PatternsMessage.Restored({ selection: memory.recall(ownerId) }))
  }))
}

/** Silent: keeps the account's choices for the next visit. */
class RememberSelection extends Command.Service<RememberSelection>()("somna/patterns/Remember", {
  args: { ownerId: Schema.String, selection: Selection }
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const memory = yield* PatternsMemory
    return ({ ownerId, selection }) => Effect.sync(() => memory.remember(ownerId, selection))
  }))
}

// The memory is one Layer for the whole app, so it outlives a visit to a dream.
export const patternsLayers = Layer.mergeAll(RestoreSelection.layer, RememberSelection.layer).pipe(
  Layer.provide(PatternsMemory.layer)
)

const journalSummary = (dreams: ReadonlyArray<Dream>): string => {
  if (!dreams.length) return "See which tags appear together."
  const start = formatMonth(dreams[dreams.length - 1].createdAt)
  const end = formatMonth(dreams[0].createdAt)
  return `${start === end ? start : `${start} – ${end}`} · ${dreams.length} ${dreams.length === 1 ? "dream" : "dreams"}`
}

const sampleSummary = (): string => {
  const period = periodOf(sampleDreams, 0)
  return `25 fictional dreams · ${period === null ? "" : periodText(period)}`
}

/**
 * Patterns: the tags on one collection, as a map and a matching list, with a
 * comparison of one tag's share between two groups, a timeline and the dreams
 * behind every number. The personal journal is the default; the fictional
 * samples are a separate collection. Counts come from the collection itself
 * and say nothing about causes.
 */
export const PatternsPage = Html.component({
  name: "PatternsPage",
  props: Schema.Struct({ ownerId: Schema.String, theme: Theme }),
  model: PatternsModel,
  message: PatternsMessage,
  restore: false,
  queries: {
    dreams: { query: ListDreams, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) }
  }
}).make({
  init: () => ({ attempt: 0, selection: defaultSelection("personal") }),
  update: {
    RequestedRestore: ($) => $.run(RestoreSelection.make({ ownerId: $.props.ownerId })),
    Restored: ($, { selection }) => selection === null || same(selection, $.model.selection) ? $.model : $.evolve({ selection }),
    ClickedRetry: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
    // Another collection starts with its own defaults; the period stays as chosen.
    ChoseDataset: ($, { dataset }) =>
      keep($, {
        ...defaultSelection(dataset),
        range: $.model.selection.range,
        compare: $.model.selection.compare
      }),
    ClickedTag: ($, { tag }) => {
      const { mode, include, exclude } = $.model.selection
      return mode === "exclude"
        ? keep($, { exclude: toggle(exclude, tag), group: null })
        : keep($, { include: toggle(include, tag), group: null })
    },
    ChoseView: ($, { list }) => keep($, { list }),
    ChoseMode: ($, { mode }) => keep($, { mode }),
    ClickedFocus: ($, { tag }) => keep($, { focus: tag, split: $.model.selection.split === tag ? null : $.model.selection.split, group: null }),
    ChoseSplit: ($, { tag }) => keep($, { split: tag, group: null }),
    ChoseRange: ($, { days }) => keep($, { range: days, group: null }),
    ToggledCompare: ($) => keep($, { compare: !$.model.selection.compare }),
    ChoseGroup: ($, { group }) => keep($, { group }),
    ClickedClear: ($) => keep($, { include: [], exclude: [], focus: null, group: null })
  },
  subscriptions: () => [Subscription.make("restore", Stream.make(PatternsMessage.RequestedRestore()))],
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Patterns")],
  view: (h, model) => {
    const sample = model.selection.dataset === "sample"
    const content = (all: ReadonlyArray<Dream>) => {
      const analysis: Analysis | null = analyse(all, model.selection)
      if (analysis === null) return nothingKept(h, sample)
      return h.div.class("pattern-stack").children(
        collectionSwitch(h, analysis.selection),
        h.details.class("pattern-controls").children(
          h.summary.children("Filters · " + analysis.matching.length + " of " + analysis.eligible.length + " · " +
            (analysis.selection.range ? analysis.selection.range + " days" : "All time")),
          filtersCard(h, analysis)
        ),
        h.div.class("tr-actions").attr("role","group").attr("aria-label","View tags").children(
          [false, true].map(list => Button(h, { size: "sm", variant: list === analysis.selection.list ? "primary" : "tonal",
            onPress: PatternsMessage.ChoseView({ list }) }).children(list ? "List" : "Map"))
        ),
        analysis.selection.list ? tagsCard(h, analysis) : mapCard(h, analysis),
        comparisonCard(h, analysis),
        analysis.selection.group !== null && sourcesCard(h, analysis),
        !sample && Comparisons(h, { key: "observations", props: { ownerId: h.props.ownerId, all,
          matching: analysis.matching, tag: analysis.selection.focus } }),
        timelineCard(h, analysis),
        analysis.selection.group === null && sourcesCard(h, analysis)
      )
    }
    return h.div.class("page page-patterns").children(
      h.section.class("hero hero-patterns").children(
        h.div.class("hero-body").children(
          h.h1.class("hero-title").children("Patterns"),
          sample
            ? h.p.class("hero-sub").children(sampleSummary())
            : AsyncResult.match(h.queries.dreams, {
                onInitial: () => h.p.class("hero-sub").children("Reading your entries…"),
                onFailure: () => h.p.class("hero-sub").children("Couldn't read the journal on this phone"),
                onSuccess: ({ value }) => h.p.class("hero-sub").children(journalSummary(value.filter(hasContent)))
              })
        )
      ),
      h.div.class("page-body").children(
        sample
          ? content(sampleDreams)
          : AsyncResult.match(h.queries.dreams, {
              onInitial: () =>
                h.div.class("skeleton").attr("role", "status").attr("aria-label", "Reading the journal").children(
                  h.div.class("skeleton-line"),
                  h.div.class("skeleton-line"),
                  h.div.class("skeleton-line")
                ),
              onFailure: (failure) =>
                h.div.class("empty").children(
                  h.h2.class("empty-title").children("Couldn't read the journal"),
                  h.p.class("empty-text").children(failureText(failure, "On-device storage didn't answer.")),
                  h.button.class("mn-btn mn-btn-primary mn-btn-md").on("click", PatternsMessage.ClickedRetry()).children("Try again")
                ),
              onSuccess: ({ value }) => {
                const all = value.filter(hasContent)
                return all.length === 0
                  ? h.div.class("empty").children(
                      Reflection(h, { class: "empty-mark" }),
                      h.h2.class("empty-title").children("Nothing to map yet"),
                      h.p.class("empty-text").children(
                        "Keep a word or a tag with a dream, and the tags that meet in one dream connect here."
                      ),
                      h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Capture.href()).children("New dream"),
                      h.div.class("empty-sample").children(
                        h.p.class("empty-text").children("Explore a separate collection of 25 fictional dreams."),
                        h.button.class("mn-btn mn-btn-ghost mn-btn-md").on("click", PatternsMessage.ChoseDataset({ dataset: "sample" })).children("Open the sample")
                      )
                    )
                  : content(all)
              }
            })
      )
    )
  }
})
