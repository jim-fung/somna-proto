import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatStamp, headingOf, parseDream, type Dream } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import {
  type Analysis,
  type GroupStat,
  type Share,
  at,
  bucketsOf,
  buildGraph,
  countIn,
  countText,
  isoDay,
  zoneOf,
  explain,
  matches,
  periodText,
  percentText
} from "./analysis.ts"
import { PatternsMessage, type Selection } from "./messages.ts"
import { sampleLabel } from "./samples.ts"
import { Timeline } from "./Timeline.ts"

/**
 * The cards of Patterns. Pure functions from one analysis to HTML; they hold
 * no state and decide nothing. The page composes them.
 */

type M = typeof PatternsMessage.Type
type H = Html.H<M>
type Part = View.Content<M> | string | false | null | undefined

const chosen = (pressed: boolean): "true" | "false" => (pressed ? "true" : "false")

const capitalise = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)

const card = (h: H, id: string, title: string, ...body: ReadonlyArray<Part>) => {
  // The fragment link must not expose the component's account-scoped key.
  const heading = id === "pattern-sources" ? id : h.id(id)
  return h.section.class("pattern-card").attr("aria-labelledby", heading).children(
    h.h2.class("pattern-heading").id(heading).children(title),
    ...body
  )
}

const note = (h: H, text: string): Part => h.p.class("pattern-note").children(text)

/** A toggle: on or off, and named by its text. */
const choice = (h: H, label: string, message: PatternsMessage, on: boolean, extra = "") =>
  h.button
    .class("pattern-choice", on && "is-on", extra)
    .attr("aria-pressed", chosen(on))
    .on("click", message)
    .children(label)

const datasetName = (selection: Selection): string =>
  selection.dataset === "sample" ? "the fictional samples" : "your journal"

/** Whether a tag is part of the combination, and how. */
const tagState = (selection: Selection, tag: string): "include" | "exclude" | "none" =>
  selection.exclude.includes(tag) ? "exclude" : selection.include.includes(tag) ? "include" : "none"

// ---------------------------------------------------------------------------

/**
 * What a rename, a merge or a removal did to the chosen tags. Empty, and so
 * not drawn, while nothing changed: a rename keeps the choice and the counts,
 * and only the name on screen moves on.
 */
export const noticesCard = (h: H, analysis: Analysis): Part =>
  analysis.notices.length === 0
    ? null
    : h.div.class("pattern-notices").attr("role", "status").children(
        analysis.notices.map((text) => h.p.key(text).class("pattern-note").children(text))
      )

/**
 * Dreams that exist only on this phone: nothing in them but an approved
 * suggestion that expired in the cloud. Each is named and linked, so it stays
 * reachable from here, and the card says why it is outside every count.
 */
export const localOnlyCard = (h: H, dreams: ReadonlyArray<Dream>): Part => {
  if (dreams.length === 0) return null
  const one = dreams.length === 1
  return card(
    h,
    "pattern-local",
    `${one ? "1 dream is" : `${dreams.length} dreams are`} on this phone only`,
    note(
      h,
      "These suggestions are available only in this Logbook. Cloud expiry or an unverified device clock can make them local. Add your own words or a tag to include a dream in comparisons."
    ),
    h.ul.class("pattern-list").children(
      dreams.map((dream) =>
        h.li.key(dream.id).class("pattern-row").children(
          h.a.class("quiet-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } })).children(headingOf(dream) || "Voice entry"),
          h.span.class("pattern-count").children(formatStamp(dream.createdAt))
        )
      )
    )
  )
}

/** Personal dreams by default; the samples are a separate, labelled collection. */
export const collectionSwitch = (h: H, selection: Selection) =>
  h.div.class("pattern-switch").attr("role", "group").attr("aria-label", "Collection").children(
    choice(h, "My journal", PatternsMessage.ChoseDataset({ dataset: "personal" }), selection.dataset === "personal"),
    choice(h, "Sample · 25 fictional dreams", PatternsMessage.ChoseDataset({ dataset: "sample" }), selection.dataset === "sample")
  )

export const filtersCard = (h: H, analysis: Analysis) => {
  const { selection, eligible, matching, period, previous } = analysis
  const graph = eligible.length === matching.length ? analysis.graph : buildGraph(eligible, null, analysis.label)
  const filtering = selection.include.length > 0 || selection.exclude.length > 0
  const unit = selection.dataset === "sample" ? "sample" : "dream"
  // The zone a hand-chosen range keeps: the one it was chosen in, whatever
  // zone this device is in now.
  const rangeZone = period.zone
  return card(
    h,
    "pattern-filters",
    "Looking at",
    note(
      h,
      `${matching.length} of ${countText(eligible.length, unit)} · ${periodText(period)}${
        selection.compare ? `, compared with the ${previous.days} days before` : ""
      }.`
    ),
    h.div.class("pattern-mode").attr("role", "group").attr("aria-label", "How chosen tags match").children(
      choice(h, "Match all", PatternsMessage.ChoseMode({ mode: "all" }), selection.mode === "all"),
      choice(h, "Match any", PatternsMessage.ChoseMode({ mode: "any" }), selection.mode === "any"),
      choice(h, "Exclude", PatternsMessage.ChoseMode({ mode: "exclude" }), selection.mode === "exclude")
    ),
    note(
      h,
      selection.mode === "exclude"
        ? "Choose the tags a dream must not carry."
        : selection.mode === "any"
          ? "Include dreams with any chosen tag."
          : "Include dreams with every chosen tag."
    ),
    graph.ranked.length === 0
      ? note(h, "No tags in this period, so there is nothing to choose.")
      : h.div.class("pattern-chips").attr("role", "group").attr("aria-label", "Tags to match").children(
          graph.ranked.map((node) => {
            const state = tagState(selection, node.tag)
            const word = state === "include" ? "chosen" : state === "exclude" ? "refused" : "not chosen"
            return h.button
              .key(node.tag)
              .class("pattern-chip", state === "include" && "is-on", state === "exclude" && "is-exclude")
              .attr("aria-pressed", chosen(state !== "none"))
              .attr("aria-label", `${analysis.label(node.tag)}, ${countText(node.count)}, ${word}`)
              .on("click", PatternsMessage.ClickedTag({ tag: node.tag }))
              .children(
                h.span.class("pattern-chip-mark").attr("aria-hidden", "true").children(state === "include" ? "+" : state === "exclude" ? "−" : ""),
                analysis.label(node.tag),
                h.span.class("pattern-chip-count").children(countText(node.count))
              )
          })
        ),
    note(
      h,
      rangeZone !== analysis.zone
        ? `Dates still use ${rangeZone}. Choose a preset to count in ${analysis.zone}. Dreams near midnight may move to another day.`
        : "Calendar days in " + analysis.zone + ". Choose the same date twice for one day."
    ),
    ...(["first", "second"] as const).map(which => {
      const first = which === "first"
      // The dates as they were written, so a range chosen in another zone still
      // reads as it was written there.
      const dates = first
        ? selection.custom ?? { from: isoDay(period.from, period.zone), to: isoDay(period.to, period.zone) }
        : selection.second
      return h.div.class("pattern-dates").children(
        (["from", "to"] as const).map(edge => h.label.class("mn-field").children(
          h.span.class("mn-label").children((first ? "Period " : "Compare ") + edge),
          h.input.class("mn-input").attr("type", "date").attr("min", "1000-01-01").attr("max", "9999-12-31")
            .value(dates?.[edge] ?? "")
            .on("change", ({ value }) => PatternsMessage.EditedWindow({ which, edge, value }))
        )),
        (first ? selection.custom : selection.second) && h.button.class("quiet-link")
          .on("click", PatternsMessage.ClearedWindow({ which })).children(first ? "Use preset" : "Remove comparison")
      )
    }),
    h.div.class("pattern-range").attr("role", "group").attr("aria-label", "Period").children(
      choice(h, "All time", PatternsMessage.ChoseRange({ days: 0 }), selection.custom === null && selection.range === 0),
      choice(h, "7 days", PatternsMessage.ChoseRange({ days: 7 }), selection.custom === null && selection.range === 7),
      choice(h, "30 days", PatternsMessage.ChoseRange({ days: 30 }), selection.custom === null && selection.range === 30),
      choice(h, "90 days", PatternsMessage.ChoseRange({ days: 90 }), selection.custom === null && selection.range === 90)
    ),
    h.div.class("pattern-row").children(
      choice(h, "Compare with the period before", PatternsMessage.ToggledCompare(), selection.compare, "pattern-wide"),
      filtering &&
        h.button.class("mn-btn mn-btn-ghost mn-btn-sm").on("click", PatternsMessage.ClickedClear()).children("Clear tags")
    )
  )
}

/** The dots and lines: the same counts as the list, drawn. */
export const mapCard = (h: H, analysis: Analysis) => {
  const { graph, selection } = analysis
  const focus = selection.focus
  const linked = new Set(
    focus === null
      ? []
      : graph.allLinks.filter((link) => link.a === focus || link.b === focus).flatMap((link) => [link.a, link.b])
  )
  const text = graph.nodes.length === 0
    ? "No tags in this period. Tags kept with a dream appear here and connect when they share one."
    : graph.nodes.length === 1
      ? "One tag in this period. Keep a second tag on a dream and the two meet here."
      : graph.allLinks.length === 0
        ? "No two tags share a dream in this period. A line appears when one dream carries both."
        : "Choose a tag to compare it. Lines connect tags that share a dream."
  return card(
    h,
    "pattern-map",
    "Tag map",
    note(h, text),
    graph.nodes.length > 0 &&
      h.svg
        .class("pattern-map")
        .attrs({ viewBox: "0 0 360 280", role: "group", "aria-label": "Tags and the dreams they share" })
        .children(
          h.g.attr("aria-hidden", "true").class("pattern-links").children(
            graph.links.map((link) => {
              const from = graph.nodes.find((node) => node.tag === link.a)
              const to = graph.nodes.find((node) => node.tag === link.b)
              return from === undefined || to === undefined
                ? null
                : h.line
                    .key(JSON.stringify([link.a, link.b]))
                    .class(
                      "pattern-link",
                      focus !== null && (link.a === focus || link.b === focus) && "is-active",
                      focus !== null && link.a !== focus && link.b !== focus && "is-dim"
                    )
                    .attrs({ x1: at(from.x), y1: at(from.y), x2: at(to.x), y2: at(to.y) })
            })
          ),
          graph.nodes.map((node) => {
            const compared = node.tag === focus
            const state = tagState(selection, node.tag)
            return h.g
              .key(node.tag)
              .class(
                "pattern-node",
                compared && "is-selected",
                !compared && linked.has(node.tag) && "is-linked",
                state === "exclude" && "is-excluded",
                focus !== null && !compared && !linked.has(node.tag) && "is-dim"
              )
              .attr("role", "button")
              .attr("tabindex", "0")
              .attr("aria-pressed", chosen(compared))
              .attr(
                "aria-label",
                `${analysis.label(node.tag)}, ${countText(node.count)}${state === "include" ? ", chosen" : state === "exclude" ? ", refused" : ""}, compare`
              )
              // Enter and Space choose a tag like a button; Space does not scroll the page.
              .on("keydown", ({ key }) => key === "Enter" || key === " " ? PatternsMessage.ClickedFocus({ tag: node.tag }) : undefined)
              .on("click", PatternsMessage.ClickedFocus({ tag: node.tag }))
              .children(
                h.circle.class("pattern-hit").attrs({ cx: at(node.x), cy: at(node.y), r: at(Math.max(node.r + 10, 18)) }),
                h.circle.class("pattern-dot").attrs({ cx: at(node.x), cy: at(node.y), r: at(node.r) }),
                h.svgText.class("pattern-name").attrs({ x: at(node.lx), y: at(node.ly), "text-anchor": node.anchor }).children(node.label)
              )
          })
        ),
    graph.ranked.length > graph.nodes.length &&
      note(h, `Showing ${graph.nodes.length} of ${graph.ranked.length} tags. Choose any tag below to bring it into view.`)
  )
}

/** The same counts as the map, as a list: one row per tag, with its share of the period's dreams. */
export const tagsCard = (h: H, analysis: Analysis) => {
  const { graph, selection, matching } = analysis
  const most = graph.ranked[0]?.count ?? 1
  const total = countText(matching.length)
  return card(
    h,
    "pattern-tags",
    "Tags in this period",
    note(h, "Each tag with the dreams that carry it. Choose a tag's name to compare its share."),
    graph.ranked.length === 0
      ? note(h, "No tags in this period.")
      : h.ol.class("pattern-list").children(
          graph.ranked.map((node) => {
            const state = tagState(selection, node.tag)
            const compared = node.tag === selection.focus
            return h.li.key(node.tag).class("pattern-row").children(
              h.button
                .class("pattern-pick", compared && "is-on")
                .attr("aria-pressed", chosen(compared))
                .attr("aria-label", `${analysis.label(node.tag)}, ${countText(node.count)} of ${total}, compare`)
                .on("click", PatternsMessage.ClickedFocus({ tag: node.tag }))
                .children(
                  analysis.label(node.tag),
                  state === "none" ? null : h.span.class("pattern-mark").children(state === "include" ? "chosen" : "refused")
                ),
              h.span.class("pattern-count").children(`${countText(node.count)} of ${total}`),
              h.svg
                .class("pattern-bar")
                .attr("aria-hidden", "true")
                .attrs({ viewBox: "0 0 100 8", preserveAspectRatio: "none" })
                .children(
                  h.rect.class("pattern-bar-track").attrs({ width: "100", height: "8", rx: "4" }),
                  h.rect.class("pattern-bar-fill").attrs({ width: at((node.count / most) * 100), height: "8", rx: "4" })
                )
            )
          })
        )
  )
}

const groupTitle = (selection: Selection, group: GroupStat, label: (key: string) => string): string =>
  selection.split === null ? "All dreams" : group.group === "with" ? `With ${label(selection.split)}` : `Without ${label(selection.split)}`

const statLine = (share: Share): string =>
  share.total === 0 ? "Share unavailable because there are no dreams to count" : `${share.count} of ${share.total} · ${percentText(share)}`

/** The comparison: the focus tag's share in each group, with its sources one tap away. */
export const comparisonCard = (h: H, analysis: Analysis) => {
  const { selection, groups, previousGroups, graph } = analysis
  if (selection.focus === null) {
    return card(
      h,
      "pattern-compare",
      "Compare a tag",
      note(h, `Choose a tag on the map or in the list to see how large a share of ${datasetName(selection)} carries it.`)
    )
  }
  const focus = selection.focus
  const name = analysis.label
  const candidates = graph.ranked.filter((node) => node.tag !== focus)
  const unit = selection.dataset === "sample" ? "samples" : "dreams"
  return card(
    h,
    "pattern-compare",
    `${name(focus)} in ${datasetName(selection)}`,
    h.div.class("pattern-row pattern-row-wrap").attr("role", "group").attr("aria-label", "Divide by").children(
      choice(h, "No division", PatternsMessage.ChoseSplit({ tag: null }), selection.split === null),
      ...candidates.map((node) => choice(h, name(node.tag), PatternsMessage.ChoseSplit({ tag: node.tag }), selection.split === node.tag))
    ),
    note(
      h,
      selection.split === null
        ? `Every ${unit.slice(0, -1)} in the period is one group. Choose a tag above to divide them into dreams with it and without it.`
        : `${capitalise(unit)} with ${name(selection.split)} are compared with ${unit} without it.`
    ),
    h.div.class("pattern-compare").children(
      groups.map((group) => {
        const before = previousGroups.find((other) => other.group === group.group)
        const open = selection.group === group.group
        const untagged = group.share.total - group.share.count
        return h.button
          .key(group.group)
          .class("pattern-stat", open && "is-on", group.share.total === 0 && "is-empty")
          .attr("aria-pressed", chosen(open))
          .attr(
            "aria-label",
            `${groupTitle(selection, group, name)}: ${statLine(group.share)} tagged ${name(focus)}; ${untagged} not tagged. Show these ${unit}`
          )
          .on("click", PatternsMessage.ChoseGroup({ group: open ? null : group.group }))
          .children(
            h.span.class("pattern-stat-name").children(groupTitle(selection, group, name)),
            h.span.class("pattern-stat-num").children(statLine(group.share)),
            h.span.class("pattern-stat-sub").children(`${untagged} without ${name(focus)}`),
            selection.compare &&
              h.span.class("pattern-stat-sub").children(before === undefined ? "" : `Previous ${analysis.previous.days} days: ${statLine(before.share)}`)
          )
      })
    ),
    selection.compare && note(h, `Previous period: ${periodText(analysis.previous)}.`),
    h.ul.class("pattern-notes").children(explain(analysis).map((text) => h.li.key(text).class("pattern-note").children(text)))
  )
}

/** The timeline: matching dreams per day, week or month, with the period before for comparison. */
export const timelineCard = (h: H, analysis: Analysis) => {
  const { buckets, matching, selection, inPrevious } = analysis
  const current = buckets.map((bucket) => countIn(matching, bucket))
  const earlier = inPrevious.filter((dream) => matches(dream, selection))
  const previous = bucketsOf(analysis.previous).map((bucket) => countIn(earlier, bucket))
  const days = analysis.period.days
  const unit = days <= 7 ? "day" : days <= 182 ? "week" : "30 days"
  return card(
    h,
    "pattern-trend",
    "Timeline",
    note(h, `${capitalise(countText(matching.length))} matching the chosen tags, per ${unit}.`),
    buckets.length === 0
      ? note(h, "No period to show.")
      : Timeline(h, {
          key: "timeline",
          props: {
            current, previous: selection.compare ? previous : [],
            first: buckets[0]?.label ?? "", last: buckets[buckets.length - 1]?.label ?? "",
            sources: "pattern-sources"
          }
        }),
    h.ul.class("pattern-ticks").children(
      buckets.map((bucket, index) =>
        h.li.key(bucket.label).children(
          `${bucket.label}: ${countText(current[index] ?? 0)}`,
          selection.compare && ` · previous period ${countText(previous[index] ?? 0)}`
        )
      )
    )
  )
}

const sourceDates = (timeZone: string) => new Intl.DateTimeFormat("en-GB", {
  timeZone, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit"
})

/** A dream in a source list, with the id its counts were traced to. */
const sourceRow = (h: H, dream: Dream, selection: Selection, inGroup: boolean, label: (key: string) => string,
  dates: Intl.DateTimeFormat, group = "sources") => {
  const id = group + ":" + dream.id
  const { title, body } = parseDream(dream.text)
  const excerpt = body.length > 140 ? `${body.slice(0, 139)}…` : body
  const sample = selection.dataset === "sample"
  const link = sample
    ? h.button.class("entry-link", "sample-link").attr("type", "button")
      .on("click", PatternsMessage.OpenedSample({ id: dream.id })).children(
        h.p.class("entry-meta").children(`${formatStamp(dream.createdAt)} · ${sampleLabel(dream)}`),
        h.h3.class("entry-title").children(title !== "" ? title : headingOf(dream)),
        excerpt !== "" && h.p.class("entry-text").children(excerpt)
      )
    : h.a.class("entry-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } }))
      .attr("data-return", id)
      .on("click", () => {
        const node = document.querySelector(".page-patterns .page-body")
        const link = Array.from(node?.querySelectorAll<HTMLElement>("[data-return]") ?? []).find(el => el.dataset.return === id)
        const expanded = Array.from(node?.querySelectorAll("details") ?? []).flatMap((el, i) => el.open ? [i] : [])
        return PatternsMessage.FollowedSource({
          source: { id, offset: link?.getBoundingClientRect().top ?? 0, expanded }, top: window.scrollY, zone: zoneOf()
        })
      }).children(
        h.p.class("entry-meta").children(dates.format(dream.createdAt)),
        h.h3.class("entry-title").children(headingOf(dream)),
        excerpt !== "" && h.p.class("entry-text").children(excerpt)
      )
  return h.article
    .key(dream.id)
    .class("entry", sample && "pattern-sample", inGroup && "pattern-source")
    .attr("data-source", dream.id)
    .children(link, dream.tags.length > 0 && h.div.class("entry-tags").children(dream.tags.map((tag) => h.span.class("mn-tag").children(label(tag)))))
}

/** The matching dreams, or one group's, so every count can be followed to what it was made of. */
/** Count each range against its own collection, including rows without the chosen tags. */
export const windowsCard = (h: H, analysis: Analysis) => {
  const { selection, windows, eligible } = analysis
  if (!windows) return eligible.length === 0
    ? note(h, "Share unavailable because there are no dreams in this period.") : null
  const { first, second, between } = windows
  const overlap = second.period.from <= first.period.to && first.period.from <= second.period.to
  // Each range counts in the zone it was chosen in; the device's zone holds the presets.
  const firstZone = first.period.zone
  const secondZone = second.period.zone
  const dates = [sourceDates(firstZone), sourceDates(secondZone)]
  return card(h, "pattern-windows", "Matching dreams by period",
    note(h, [firstZone === secondZone ? firstZone : `${firstZone} · compare period in ${secondZone}`,
      selection.mode === "any" ? "Match any" : "Match all", ...selection.include.map(analysis.label), ...selection.exclude.map(key => "Exclude " + analysis.label(key))].join(" · ")),
    note(h, overlap ? "Overlapping dates count independently in each period." :
      between === 1 ? "One intervening day excluded." : between + " intervening days excluded."),
    ...[first, second].map(({ period, eligible, matching, share }, index) =>
      h.details.class("pattern-window").children(
        h.summary.children(periodText(period) + " · " + statLine(share)),
        h.div.class("pattern-dreams").children(eligible.map(dream =>
          h.div.key(dream.id).children(
            h.small.children(matching.includes(dream) ? "Matches" : "Outside selection"),
            sourceRow(h, dream, selection, false, analysis.label, dates[index], "window-" + index)
          )
        ))
      )
    )
  )
}

export const sourcesCard = (h: H, analysis: Analysis) => {
  const { selection, matching, groups } = analysis
  const name = analysis.label
  const group = selection.group === null ? undefined : groups.find((other) => other.group === selection.group)
  const dates = sourceDates(analysis.period.zone)
  const listed = group === undefined ? matching : [...group.tagged, ...group.dreams.filter(d => !d.tags.includes(selection.focus ?? ""))]
  const unit = selection.dataset === "sample" ? "samples" : "dreams"
  const title = group === undefined
    ? `Matching ${unit} · ${countText(listed.length)}`
    : `${selection.focus === null ? "" : name(selection.focus)} · ${groupTitle(selection, group, name)} · ${statLine(group.share)}`
  const filtered = selection.include.length > 0 || selection.exclude.length > 0
  return card(
    h,
    "pattern-sources",
    title,
    note(
      h,
      group === undefined
        ? filtered
          ? `${capitalise(unit)} in the period that satisfy the chosen tags.`
          : `Every ${unit.slice(0, -1)} in the period. Choose tags above to narrow this list.`
        : `All ${group.dreams.length} in this group. The first ${group.tagged.length} carry ${selection.focus === null ? "" : name(selection.focus)}.`
    ),
    listed.length === 0
      ? note(h, "Nothing to list: no dream in this period matches.")
      : h.div.class("pattern-dreams").children(listed.map((dream) => sourceRow(h, dream, selection, group !== undefined, name, dates))),
    group !== undefined &&
      h.div.class("pattern-actions").children(
        h.button.class("mn-btn mn-btn-ghost mn-btn-sm").on("click", PatternsMessage.ChoseGroup({ group: null })).children("Show all matching")
      )
  )
}
