import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Reflection, Theme } from "../../../../packages/ui/src/index.ts"
import { Dream, formatMonth, formatStamp, headingOf } from "../domain/Dream.ts"
import { failureText, ListDreams } from "../journal/Status.ts"
import { AppRoute } from "../routes.ts"

const PatternsMessage = UiSchema.TaggedEnum({
  ClickedRetry: {},
  ClickedTag: { tag: Schema.String },
  ClickedClear: {}
})
type PatternsMessage = typeof PatternsMessage.Type

interface TagCount {
  readonly tag: string
  readonly count: number
}

/** Two tags and the number of dreams that carry both. */
interface TagLink {
  readonly a: string
  readonly b: string
  readonly count: number
}

interface TagNode extends TagCount {
  readonly x: number
  readonly y: number
  readonly r: number
  /** Where the label sits and how it is shortened to fit there. */
  readonly label: string
  readonly lx: number
  readonly ly: number
  readonly anchor: "start" | "middle" | "end"
}

interface TagGraph {
  readonly nodes: ReadonlyArray<TagNode>
  readonly links: ReadonlyArray<TagLink>
  readonly ranked: ReadonlyArray<TagCount>
  readonly allLinks: ReadonlyArray<TagLink>
}

/** The map stays readable: at most this many of the most-used tags are drawn. */
const MAP_TAGS = 12
const VIEW_W = 360
const VIEW_H = 280
const CX = VIEW_W / 2
const CY = VIEW_H / 2
const RX = 80
const RY = 86
const LABEL_FONT = 13

/** One decimal keeps the markup small without visible steps. */
const at = (value: number): string => (Math.round(value * 10) / 10).toString()

/** A tag shortened to the room beside its dot; the list below keeps the whole tag. */
const fit = (tag: string, room: number): string => {
  const chars = Math.max(3, Math.floor(room / (LABEL_FONT * 0.56)))
  return tag.length > chars ? `${tag.slice(0, chars - 1)}…` : tag
}

/** Runs the tags that share the most dreams next to each other around the ring. */
const chain = (nodes: ReadonlyArray<TagCount>, links: ReadonlyArray<TagLink>): ReadonlyArray<TagCount> => {
  const shared = (x: string, y: string): number =>
    links.find((link) => (link.a === x && link.b === y) || (link.a === y && link.b === x))?.count ?? 0
  const rest = [...nodes]
  const ordered: Array<TagCount> = []
  while (rest.length > 0) {
    const previous = ordered[ordered.length - 1]
    let pick = 0
    for (let index = 1; index < rest.length; index++) {
      const candidate = rest[index]
      const ahead = previous === undefined
        ? candidate.count - rest[pick].count
        : shared(previous.tag, candidate.tag) - shared(previous.tag, rest[pick].tag)
      if (ahead > 0) pick = index
    }
    ordered.push(...rest.splice(pick, 1))
  }
  return ordered
}

const place = (nodes: ReadonlyArray<TagCount>): ReadonlyArray<TagNode> => {
  const most = nodes[0]?.count ?? 1
  return nodes.map((node, index) => {
    const angle = -Math.PI / 2 + (index * Math.PI * 2) / Math.max(nodes.length, 1)
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    const x = CX + RX * cos
    const y = CY + RY * sin
    const r = 5 + 9 * (node.count / most)
    const side = cos > 0.38 ? "right" : cos < -0.38 ? "left" : sin < 0 ? "top" : "bottom"
    const lx = side === "right" ? x + r + 6 : side === "left" ? x - r - 6 : x
    const ly = side === "top" ? y - r - 9 : side === "bottom" ? y + r + 16 : y + 4.5
    const room = side === "right"
      ? VIEW_W - lx - 4
      : side === "left"
        ? lx - 4
        : 2 * Math.min(lx, VIEW_W - lx) - 8
    return {
      tag: node.tag,
      count: node.count,
      x,
      y,
      r,
      lx,
      ly,
      anchor: side === "right" ? "start" : side === "left" ? "end" : "middle",
      label: fit(node.tag, room)
    }
  })
}

/** The tags on the entries themselves and the lines between those that share a dream. */
const buildGraph = (dreams: ReadonlyArray<Dream>, selected: string | null): TagGraph => {
  const counts = new Map<string, number>()
  const pairs = new Map<string, TagLink>()
  for (const dream of dreams) {
    const tags = Array.from(new Set(dream.tags)).sort()
    for (const tag of tags) counts.set(tag, (counts.get(tag) ?? 0) + 1)
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        const key = JSON.stringify([tags[i], tags[j]])
        const pair = pairs.get(key)
        if (pair) pairs.set(key, { ...pair, count: pair.count + 1 })
        else pairs.set(key, { a: tags[i], b: tags[j], count: 1 })
      }
    }
  }
  const ranked = Array.from(counts, ([tag, count]) => ({ tag, count })).sort((a, b) =>
    b.count - a.count || a.tag.localeCompare(b.tag)
  )
  const allLinks = Array.from(pairs.values())
  // Limit only the drawing. A choice from the full list brings its strongest links into view.
  const shown = new Set<string>()
  if (selected !== null && counts.has(selected) && ranked.length > MAP_TAGS) {
    shown.add(selected)
    for (const partner of partnersOf(allLinks, selected)) {
      if (shown.size === MAP_TAGS) break
      shown.add(partner.tag)
    }
  }
  for (const node of ranked) {
    if (shown.size === MAP_TAGS) break
    shown.add(node.tag)
  }
  const links = allLinks.filter((link) => shown.has(link.a) && shown.has(link.b))
  const nodes = place(chain(ranked.filter((node) => shown.has(node.tag)), links))
  return { nodes, links, ranked, allLinks }
}

/** What one tag shares a dream with, most shared dreams first. */
const partnersOf = (links: ReadonlyArray<TagLink>, tag: string): ReadonlyArray<TagCount> =>
  links
    .filter((link) => link.a === tag || link.b === tag)
    .map((link) => ({ tag: link.a === tag ? link.b : link.a, count: link.count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))

const mapNote = (graph: TagGraph): string => {
  if (graph.nodes.length === 0) return "No tags yet. Tags you keep with a dream appear here and connect when they share one."
  if (graph.nodes.length === 1) return "One tag so far. Keep a second tag on a dream and the two meet here."
  if (graph.allLinks.length === 0) return "No two tags share a dream yet. A line appears when one dream carries both."
  return "Each dot is a tag. A line connects tags from the same dream. Choose a tag to compare."
}

const dreamsText = (count: number): string => `${count} ${count === 1 ? "dream" : "dreams"}`

const hasContent = (entry: Dream) => !!(entry.text || entry.tags.length || entry.voice)
const journalSummary = (dreams: ReadonlyArray<Dream>): string => {
  if (dreams.length === 0) return "No entries yet"
  const start = formatMonth(dreams[dreams.length - 1].createdAt)
  const end = formatMonth(dreams[0].createdAt)
  return `${start === end ? start : `${start} – ${end}`} · ${dreamsText(dreams.length)}`
}

const mapCard = (h: Html.H<PatternsMessage>, graph: TagGraph, selected: string | null, linked: ReadonlySet<string>) =>
  h.section.class("pattern-card").attr("aria-labelledby", h.id("pattern-map")).children(
    h.h2.class("pattern-heading").id(h.id("pattern-map")).children("Tag map"),
    h.p.class("pattern-note").children(mapNote(graph)),
    graph.nodes.length > 0 &&
      h.svg
        .class("pattern-map")
        .attrs({ viewBox: `0 0 ${VIEW_W} ${VIEW_H}`, role: "group", "aria-label": "Tags and the dreams they share" })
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
                      selected !== null && (link.a === selected || link.b === selected) && "is-active",
                      selected !== null && link.a !== selected && link.b !== selected && "is-dim"
                    )
                    .attrs({ x1: at(from.x), y1: at(from.y), x2: at(to.x), y2: at(to.y) })
            })
          ),
          graph.nodes.map((node) => {
            const chosen = node.tag === selected
            return h.g
              .key(node.tag)
              .class(
                "pattern-node",
                chosen && "is-selected",
                !chosen && node.tag !== selected && linked.has(node.tag) && "is-linked",
                selected !== null && !chosen && !linked.has(node.tag) && "is-dim"
              )
              .attr("role", "button")
              .attr("tabindex", "0")
              .attr("aria-pressed", chosen ? "true" : "false")
              .attr("aria-label", `${node.tag}, ${dreamsText(node.count)}`)
              // Enter and Space choose a tag like a button; Space does not scroll the page.
              .on("keydown", ({ key }) => key === "Enter" || key === " " ? PatternsMessage.ClickedTag({ tag: node.tag }) : undefined, { preventDefault: true })
              .on("click", PatternsMessage.ClickedTag({ tag: node.tag }))
              .children(
                h.circle.class("pattern-hit").attrs({ cx: at(node.x), cy: at(node.y), r: at(Math.max(node.r + 10, 18)) }),
                h.circle.class("pattern-dot").attrs({ cx: at(node.x), cy: at(node.y), r: at(node.r) }),
                h.svgText.class("pattern-name").attrs({ x: at(node.lx), y: at(node.ly), "text-anchor": node.anchor }).children(node.label)
              )
          })
        ),
    graph.ranked.length > graph.nodes.length &&
      h.p.class("pattern-note").children(`Showing ${graph.nodes.length} of ${graph.ranked.length} tags. Choose any tag below to bring it into view.`)
  )

/**
 * Patterns: the tags on the entries kept on this phone, as a map of the tags
 * that meet in one dream and a list that says the same in words. Every count
 * comes from the journal itself, and nothing here speaks for any other device.
 */
export const PatternsPage = Html.component({
  name: "PatternsPage",
  props: Schema.Struct({ ownerId: Schema.String, theme: Theme }),
  model: Schema.Struct({ attempt: Schema.Number, selected: Schema.NullOr(Schema.String) }),
  message: PatternsMessage,
  restore: false,
  queries: {
    dreams: { query: ListDreams, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) }
  }
}).make({
  init: () => ({ attempt: 0, selected: null }),
  update: {
    ClickedRetry: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
    // Choosing the chosen tag again shows the whole map.
    ClickedTag: ($, { tag }) => $.evolve({ selected: $.model.selected === tag ? null : tag }),
    ClickedClear: ($) => $.evolve({ selected: null })
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Patterns")],
  view: (h, model) =>
    h.div.class("page page-patterns").children(
      h.section.class("hero hero-patterns").children(
        h.div.class("hero-body").children(
          h.h1.class("hero-title").children("Patterns"),
          AsyncResult.match(h.queries.dreams, {
            onInitial: () => h.p.class("hero-sub").children("Reading your entries…"),
            onFailure: () => h.p.class("hero-sub").children("Couldn't read the journal on this phone"),
            onSuccess: ({ value }) => h.p.class("hero-sub").children(journalSummary(value.filter(hasContent)))
          })
        )
      ),
      h.div.class("page-body").children(
        AsyncResult.match(h.queries.dreams, {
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
          onSuccess: ({ value: entries }) => {
            const value = entries.filter(hasContent)
            if (value.length === 0) {
              return h.div.class("empty").children(
                Reflection(h, { class: "empty-mark" }),
                h.h2.class("empty-title").children("Nothing to map yet"),
                h.p.class("empty-text").children("Keep a word or a tag with a dream, and the tags that meet in one dream connect here."),
                h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Capture.href()).children("New dream")
              )
            }
            const graph = buildGraph(value, model.selected)
            // A tag that has left the journal no longer counts as chosen.
            const selected = graph.nodes.some((node) => node.tag === model.selected) ? model.selected : null
            const partners = selected === null ? [] : partnersOf(graph.allLinks, selected)
            const linked = new Set(partners.map((partner) => partner.tag))
            const matching = selected === null ? [] : value.filter((dream) => dream.tags.includes(selected))
            const mostShared = partners[0]?.count ?? 1
            return h.div.class("pattern-stack").children(
              mapCard(h, graph, selected, linked),
              graph.nodes.length > 0 &&
                h.section.class("pattern-card").attr("aria-labelledby", h.id("pattern-tags")).children(
                  h.h2.class("pattern-heading").id(h.id("pattern-tags")).children("Tags"),
                  h.p.class("pattern-note").children("Choose a tag to see what it shares a dream with."),
                  h.div.class("pattern-chips").attr("role", "group").attr("aria-label", "Tags").children(
                    graph.ranked.map((node) =>
                      h.button
                        .key(node.tag)
                        .class("pattern-chip")
                        .attr("aria-pressed", node.tag === selected ? "true" : "false")
                        .on("click", PatternsMessage.ClickedTag({ tag: node.tag }))
                        .children(
                          node.tag,
                          h.span.class("pattern-chip-count").children(dreamsText(node.count))
                        )
                    )
                  )
                ),
              selected !== null &&
                h.section.class("pattern-card").attr("aria-labelledby", h.id("pattern-compare")).children(
                  h.h2.class("pattern-heading").id(h.id("pattern-compare")).children(`${selected} shares a dream with`),
                  partners.length === 0
                    ? h.p.class("pattern-note").children(`No other tag shares a dream with ${selected} yet.`)
                    : h.ol.class("pattern-list").children(
                        partners.map((partner) =>
                          h.li.key(partner.tag).class("pattern-row").children(
                            h.button
                              .class("pattern-pick")
                              .attr("aria-label", `Compare ${partner.tag} instead`)
                              .on("click", PatternsMessage.ClickedTag({ tag: partner.tag }))
                              .children(partner.tag),
                            h.span.class("pattern-count").children(dreamsText(partner.count)),
                            h.svg
                              .class("pattern-bar")
                              .attr("aria-hidden", "true")
                              .attrs({ viewBox: "0 0 100 8", preserveAspectRatio: "none" })
                              .children(
                                h.rect.class("pattern-bar-track").attrs({ width: "100", height: "8", rx: "4" }),
                                h.rect.class("pattern-bar-fill").attrs({ width: at((partner.count / mostShared) * 100), height: "8", rx: "4" })
                              )
                          )
                        )
                      ),
                  h.div.class("pattern-actions").children(
                    h.button.class("mn-btn mn-btn-ghost mn-btn-sm").on("click", PatternsMessage.ClickedClear()).children("Show all tags")
                  )
                ),
              selected !== null &&
                h.section.class("pattern-card").attr("aria-labelledby", h.id("pattern-dreams")).children(
                  h.h2.class("pattern-heading").id(h.id("pattern-dreams")).children(`${dreamsText(matching.length)} with ${selected}`),
                  h.div.class("pattern-dreams").children(
                    matching.map((dream) =>
                      h.article.key(dream.id).class("entry").children(
                        h.a.class("entry-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } })).children(
                          h.p.class("entry-meta").children(formatStamp(dream.createdAt)),
                          h.h3.class("entry-title").children(headingOf(dream))
                        ),
                        dream.text.trim() !== "" && dream.tags.length > 1 &&
                          h.div.class("entry-tags").children(
                            dream.tags.filter((tag) => tag !== selected).map((tag) => h.span.class("mn-tag").children(tag))
                          )
                      )
                    )
                  )
                )
            )
          }
        })
      )
    )
})
