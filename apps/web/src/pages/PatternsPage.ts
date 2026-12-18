import { onReplicaChange } from "../sync/Session.ts"
import { Effect, Layer, Result, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Head, Mount, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { Reflection, Sheet, Theme } from "../../../../packages/ui/src/index.ts"
import { formatMonth, headingOf, parseDream, type Dream } from "../domain/Dream.ts"
import { failureText } from "../journal/Status.ts"
import { ReadPatterns, type Snapshot } from "../journal/Queries.ts"
import { AppRoute } from "../routes.ts"
import {
  analyse,
  dayOf,
  isoDay,
  hasContent,
  identityOf,
  localOnlyDream,
  periodOf,
  periodText,
  resolveSelection,
  sharedContent,
  zoneOf,
  type Analysis,
  type Identity
} from "../patterns/analysis.ts"
import { Comparisons } from "../trainer/Comparisons.ts"
import { Button } from "../../../../packages/ui/src/index.ts"
import { PatternsMemory } from "../patterns/memory.ts"
import { defaultSelection, PatternsMessage, Selection, SourceAnchor } from "../patterns/messages.ts"
import { sampleDreams, sampleLabel } from "../patterns/samples.ts"
import {
  collectionSwitch,
  comparisonCard,
  filtersCard,
  localOnlyCard,
  mapCard,
  noticesCard,
  sourcesCard,
  windowsCard,
  tagsCard,
  timelineCard
} from "../patterns/view.ts"

const PatternsModel = Schema.Struct({
  attempt: Schema.Number,
  sampleId: Schema.NullOr(Schema.String),
  selection: Selection,
  /** How far the page stood when its reader last moved on, for the way back. */
  top: Schema.NullOr(Schema.Number),
  /** The source that was followed last, for the way back. */
  source: Schema.NullOr(SourceAnchor)
})
type PatternsModel = typeof PatternsModel.Type

const toggle = (tags: ReadonlyArray<string>, tag: string): ReadonlyArray<string> =>
  tags.includes(tag) ? tags.filter((other) => other !== tag) : [...tags, tag]

/** The `$` of this page's update handlers, with the page's queries. */
type Updater<D> = D extends Component.Definition<
  infer _N, infer P, infer M, infer Msg, infer _E, infer _V, infer L, infer _Rcv, infer _Sl, infer SR, infer _SV, infer _Rp, infer _K, infer _Ch
> ? Component.Update<M, Msg, never, P, L, Msg, SR> : never

type UpdateSelection = Updater<typeof PatternsDef>

/** The tag identities the journal has given; none yet while it is being read. */
const identities = (result: AsyncResult.AsyncResult<Snapshot, unknown>): Identity =>
  identityOf(AsyncResult.isSuccess(result) ? result.value.tags : [])

/**
 * The choices as they count now. Chosen tags are keys: a rename changes only
 * their label, and a choice made under an old name or a merged tag is carried
 * to the tag it is now. What that dropped or widened is said by the analysis,
 * not decided here.
 */
const carried = ($: UpdateSelection): Selection =>
  $.model.selection.dataset === "sample" ? $.model.selection : resolveSelection($.model.selection, identities($.queries.snapshot)).selection

const keep = ($: UpdateSelection, patch: Partial<Selection>) => {
  const selection: Selection = { ...carried($), ...patch }
  return $.evolve({ selection, source: null, top: null }).run(RememberSelection.make({
    ownerId: $.props.ownerId,
    selection,
    source: null,
    top: null
  }))
}

const nothingKept = (h: Html.H<typeof PatternsMessage.Type>, sample: boolean) =>
  h.div.class("empty").children(
    h.h2.class("empty-title").children(sample ? "The sample has no dreams" : "Nothing kept yet"),
    h.p.class("empty-text").children("There is nothing in this collection to look at.")
  )

/** The journal holds dreams, but none that another device can see. They are still reachable from here. */
const nothingShared = (h: Html.H<typeof PatternsMessage.Type>, here: ReadonlyArray<Dream>) =>
  h.div.class("empty").children(
    h.h2.class("empty-title").children("Nothing to compare yet"),
    h.p.class("empty-text").children(
      "Only local suggestions remain. Add your own words or a tag to include a dream in comparisons."
    ),
    h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Capture.href()).children("New dream"),
    h.div.class("empty-sample").children(localOnlyCard(h, here))
  )

/** Reads the account's remembered choices, and where its reader stood, back when the page opens. */
class RestoreSelection extends Command.Service<RestoreSelection>()("somna/patterns/Restore", {
  args: { ownerId: Schema.String },
  success: PatternsMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const memory = yield* PatternsMemory
    return ({ ownerId }) => Effect.sync(() => {
      const recalled = memory.recall(ownerId)
      return PatternsMessage.Restored({
        selection: recalled?.selection ?? null,
        source: recalled?.source ?? null,
        top: recalled?.top ?? null
      })
    })
  }))
}

/** Silent: keeps the account's choices, and where its reader stood, for the next visit. */
class RememberSelection extends Command.Service<RememberSelection>()("somna/patterns/Remember", {
  args: { ownerId: Schema.String, selection: Selection, source: Schema.NullOr(SourceAnchor), top: Schema.NullOr(Schema.Number) }
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const memory = yield* PatternsMemory
    return ({ ownerId, selection, source, top }) => Effect.sync(() => memory.remember(ownerId, { selection, source, top }))
  }))
}

// The memory is one Layer for the whole app, so it outlives a visit to a dream.
export const patternsLayers = Layer.mergeAll(RestoreSelection.layer, RememberSelection.layer).pipe(
  Layer.provide(PatternsMemory.layer)
)

// Restore only on entry, once the async snapshot has replaced the skeleton.
// Content above the source can change height after travel or another edit.
const ScrollAnchor = Mount.makeStream(
  "ScrollAnchor",
  { args: { top: Schema.NullOr(Schema.Number), source: Schema.NullOr(SourceAnchor), ready: Schema.Boolean } },
  (node: HTMLElement, args, changes) =>
    Stream.merge(Stream.make(args), changes).pipe(
      Stream.filterMap(a => !a.ready || a.source === null ? Result.fail(false) : Result.succeed(a)),
      Stream.take(1),
      Stream.tap(({ top, source }) => Effect.sync(() => {
        if (!source || !node.isConnected) return
        node.querySelectorAll("details").forEach((details, i) => { details.open = source.expanded.includes(i) })
        const link = Array.from(node.querySelectorAll<HTMLElement>("[data-return]")).find(el => el.dataset.return === source.id)
        const y = link ? window.scrollY + link.getBoundingClientRect().top - source.offset : top
        if (y !== null) window.scrollTo({ top: y, behavior: "instant" })
        link?.focus({ preventScroll: true })
      })),
      Stream.map(() => Component.noop)
    )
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
const PatternsDef = Html.component({
  name: "PatternsPage",
  props: Schema.Struct({ ownerId: Schema.String, theme: Theme }),
  model: PatternsModel,
  message: PatternsMessage,
  restore: false,
  queries: {
    snapshot: {
      query: ReadPatterns, dropPrevious: true, restore: false,
      args: ({ props, model }) => model.selection.dataset === "sample"
        ? undefined : { ownerId: props.ownerId, attempt: model.attempt }
    }
  }
})

export const PatternsPage = PatternsDef.make({
  init: () => ({ attempt: 0, sampleId: null, selection: defaultSelection("personal"), top: null, source: null }),
  update: {
    RequestedRestore: ($) => $.run(RestoreSelection.make({ ownerId: $.props.ownerId })),
    Restored: ($, { selection, source, top }) =>
      selection === null ? $.model : $.evolve({ selection, source, top }),
    FollowedSource: ($, { source, top, zone }) => {
      const current = carried($)
      return $.run(RememberSelection.make({
        ownerId: $.props.ownerId, selection: { ...current, basis: current.basis ?? zone }, source, top
      }))
    },
    ClickedRetry: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
    // Another collection starts with its own defaults; the period stays as chosen.
    ChoseDataset: ($, { dataset }) =>
      keep($, {
        ...defaultSelection(dataset),
        range: $.model.selection.range,
        custom: $.model.selection.custom,
        second: $.model.selection.second,
        compare: $.model.selection.compare
      }),
    ClickedTag: ($, { tag }) => {
      const { mode, include, exclude } = carried($)
      return mode === "exclude"
        ? keep($, { exclude: toggle(exclude, tag), group: null })
        : keep($, { include: toggle(include, tag), group: null })
    },
    ChoseView: ($, { list }) => keep($, { list }),
    ChoseMode: ($, { mode }) => keep($, { mode }),
    ClickedFocus: ($, { tag }) => {
      const { split } = carried($)
      return keep($, { focus: tag, split: split === tag ? null : split, group: null })
    },
    ChoseSplit: ($, { tag }) => keep($, { split: tag, group: null }),
    ChoseRange: ($, { days }) => keep($, { range: days, custom: null, basis: null, group: null }),
    OpenedSample: ($, { id }) => $.evolve({ sampleId: id }),
    ClosedSample: $ => $.evolve({ sampleId: null }),
    EditedWindow: ($, { which, edge, value }) => {
      if (value === "") return keep($, { [which === "first" ? "custom" : "second"]: null, group: null })
      const selection = carried($)
      const key = which === "first" ? "custom" : "second"
      const dreams = selection.dataset === "sample" ? sampleDreams :
        AsyncResult.isSuccess($.queries.snapshot) ? $.queries.snapshot.value.dreams.filter(sharedContent) : []
      const period = periodOf(dreams, selection.range, selection.custom, selection.basis ?? zoneOf())
      // A range made here counts in this zone; one already chosen keeps the zone it was made in.
      const zone = selection[key]?.zone ?? selection.basis ?? zoneOf()
      if (dayOf(value, zone) === null) return $.model
      const current = selection[key] ?? (which === "first" && period
        ? { from: isoDay(period.from, period.zone), to: isoDay(period.to, period.zone), zone }
        : { from: value, to: value, zone })
      const dates = { ...current, [edge]: value }
      if (dates.from > dates.to) dates.from = dates.to = value
      return keep($, { [key]: dates, compare: false, group: null })
    },
    ClearedWindow: ($, { which }) => keep($, which === "first" ? { custom: null, basis: null, group: null } : { second: null, group: null }),
    ToggledCompare: ($) => keep($, { compare: !$.model.selection.compare, second: null }),
    ChoseGroup: ($, { group }) => keep($, { group }),
    ClickedClear: ($) => keep($, { include: [], exclude: [], focus: null, group: null })
  },
  subscriptions: ({ props }) => [
    Subscription.make("restore", Stream.make(PatternsMessage.RequestedRestore())),
    onReplicaChange(props.ownerId, null, PatternsMessage.ClickedRetry())
  ],
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Patterns")],
  view: (h, model) => {
    const sample = model.selection.dataset === "sample"
    const opened = sample ? sampleDreams.find(d => d.id === model.sampleId) : undefined
    const snapshot = h.queries.snapshot
    const counting = snapshot.waiting || AsyncResult.isInitial(snapshot) ||
      (AsyncResult.isSuccess(snapshot) && snapshot.value.attempt !== model.attempt)
    // The position is brought back once real content stands where the skeleton was.
    const ready = sample ? true : !counting && AsyncResult.isSuccess(snapshot)
    const reading = h.div.class("skeleton").attr("role", "status").attr("aria-label", "Reading the journal").children(
      h.div.class("skeleton-line"),
      h.div.class("skeleton-line"),
      h.div.class("skeleton-line")
    )
    // `all` holds only what every device can see. `here` holds the dreams that
    // exist only on this phone: counted nowhere, listed so they stay reachable.
    const content = (all: ReadonlyArray<Dream>, identity: Identity, here: ReadonlyArray<Dream>, records: Snapshot["records"] = []) => {
      const analysis: Analysis | null = analyse(all, model.selection, identity)
      if (analysis === null) return nothingKept(h, sample)
      // The trainer's comparison reads dreams by their labels, as the journal shows them.
      const shown = new Map(all.map((dream) => [dream.id, dream] as const))
      return h.div.class("pattern-stack").children(
        collectionSwitch(h, analysis.selection),
        !sample && h.p.class("hero-sub").children(
          String(all.length), all.length === 1 ? " shared dream" : " shared dreams", " before filters. ",
          "Counts include your words, tags and current approvals. They update after sync, edits or expiry. Local-only suggestions never count on their own."
        ),
        noticesCard(h, analysis),
        localOnlyCard(h, here),
        h.details.class("pattern-controls").children(
          h.summary.children("Filters · " + analysis.matching.length + " of " + analysis.eligible.length + " · " +
            (analysis.selection.custom ? periodText(analysis.period)
              : analysis.selection.range ? analysis.selection.range + " days" : "All time")),
          filtersCard(h, analysis)
        ),
        h.div.class("tr-actions").attr("role","group").attr("aria-label","View tags").children(
          [false, true].map(list => Button(h, { size: "sm", variant: list === analysis.selection.list ? "primary" : "tonal",
            onPress: PatternsMessage.ChoseView({ list }) }).children(list ? "List" : "Map"))
        ),
        windowsCard(h, analysis),
        analysis.selection.list ? tagsCard(h, analysis) : mapCard(h, analysis),
        comparisonCard(h, analysis),
        analysis.selection.group !== null && sourcesCard(h, analysis),
        !sample && Comparisons(h, { key: "observations", props: { records, all,
          matching: analysis.matching.map((dream) => shown.get(dream.id) ?? dream),
          tag: analysis.selection.focus === null ? null : analysis.label(analysis.selection.focus),
          excluded: here.length
        } }),
        timelineCard(h, analysis),
        analysis.selection.group === null && sourcesCard(h, analysis)
      )
    }
    return h.div.class("page page-patterns").children(
      Sheet(h, {
        open: !!opened,
        title: opened ? headingOf(opened) : "Sample",
        description: opened ? sampleLabel(opened) + " · Fictional · Read only" : undefined,
        onRequestClose: () => PatternsMessage.ClosedSample(),
        children: opened ? [
          h.p.class("entry-meta").children(isoDay(opened.createdAt), " · ", opened.tags.join(" · ")),
          h.p.class("entry-text").children(parseDream(opened.text).body),
          Button(h, { onPress: PatternsMessage.ClosedSample() }).children("Back to sources")
        ] : []
      }),
      h.section.class("hero hero-patterns").children(
        h.div.class("hero-body").children(
          h.h1.class("hero-title").children("Patterns"),
          sample
            ? h.p.class("hero-sub").children(sampleSummary())
            : counting ? h.p.class("hero-sub").attr("role", "status").children("Updating counts… Your filters are kept.")
            : AsyncResult.match(snapshot, {
                onInitial: () => h.p.class("hero-sub").children("Reading your entries…"),
                onFailure: () => h.p.class("hero-sub").children("Couldn't read the journal on this phone"),
                onSuccess: ({ value }) => h.p.class("hero-sub").children(journalSummary(value.dreams.filter(sharedContent)),
                  " · Device snapshot " + value.generation + "." + value.revision)
              })
        )
      ),
      h.div.class("page-body").onMount(ScrollAnchor({ top: model.top, source: model.source, ready })).children(
        sample
          ? content(sampleDreams, identityOf([]), [])
          : counting ? reading : AsyncResult.match(snapshot, {
              onInitial: () => reading,
              onFailure: (failure) =>
                h.div.class("empty").children(
                  h.h2.class("empty-title").attr("role", "alert").children("Recount interrupted"),
                  h.p.class("empty-text").children(failureText(failure, "On-device storage didn't answer.")),
                  h.button.class("mn-btn mn-btn-primary mn-btn-md").on("click", PatternsMessage.ClickedRetry()).children("Try counting again"),
                  h.a.class("quiet-link").attr("href", AppRoute.Logbook.href()).children("Read the Logbook")
                ),
              // The dreams and the identity of their tags are read together: until both are
              // in, a renamed tag could look like a missing one and widen the list for a moment.
              onSuccess: ({ value }) => {
                const all = value.dreams.filter(hasContent)
                // Compared: what every device can see. On this phone only: nothing but an
                // approved suggestion that expired in the cloud, kept in the journal and out of the counts.
                const kept = all.filter(sharedContent)
                const here = all.filter(localOnlyDream)
                return kept.length === 0 && here.length > 0
                  ? nothingShared(h, here)
                  : kept.length === 0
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
                  : content(kept, identityOf(value.tags), here, value.records)
              }
            })
      )
    )
  }
})
