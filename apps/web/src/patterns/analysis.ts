import { formatDay, formatMonth, type Dream } from "../domain/Dream.ts"
import type { Group, Mode, RangeDays, Selection } from "./messages.ts"

/**
 * Everything Patterns counts. Pure functions over one set of dreams: the
 * personal journal or the fictional samples. Each result names the dreams it
 * was made from, so every number can be traced to its sources.
 */

export const DAY_MS = 86_400_000
const shiftDay = (time: number, days: number) => {
  const date = new Date(time)
  date.setDate(date.getDate() + days)
  return date.getTime()
}

/** Dreams that read as an entry: words, a tag or a voice note. */
export const hasContent = (dream: Dream): boolean => !!(dream.text || dream.tags.length || dream.voice)

/** Local midnight of the day a time falls in. */
export const dayStart = (time: number): number => {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * A dream carrying none of the refused tags and, unless the mode is exclude,
 * all or any of the chosen ones.
 */
export const matches = (dream: Dream, selection: Selection): boolean => {
  if (selection.exclude.some((tag) => dream.tags.includes(tag))) return false
  if (selection.mode === "exclude" || selection.include.length === 0) return true
  return selection.mode === "any"
    ? selection.include.some((tag) => dream.tags.includes(tag))
    : selection.include.every((tag) => dream.tags.includes(tag))
}

export interface Period {
  /** First day, at local midnight. */
  readonly from: number
  /** Last day, at local midnight. */
  readonly to: number
  readonly days: number
}

/**
 * The period looked at: the last `days` days ending on the newest dream's
 * day, or the whole span from the oldest to the newest dream. The newest
 * dream, not today, is the anchor, so the samples keep their own dates.
 */
export const periodOf = (dreams: ReadonlyArray<Dream>, days: RangeDays): Period | null => {
  if (dreams.length === 0) return null
  let newest = 0
  let oldest = Number.MAX_SAFE_INTEGER
  for (const dream of dreams) {
    const day = dayStart(dream.createdAt)
    if (day > newest) newest = day
    if (day < oldest) oldest = day
  }
  if (days === 0) {
    const span = Math.round((newest - oldest) / DAY_MS) + 1
    return { from: oldest, to: newest, days: span }
  }
  return { from: shiftDay(newest, 1 - days), to: newest, days }
}

/** The period of the same length just before another one. */
export const periodBefore = (period: Period): Period => ({
  from: shiftDay(period.from, -period.days),
  to: shiftDay(period.from, -1),
  days: period.days
})

export const inPeriod = (dream: Dream, period: Period): boolean =>
  dream.createdAt >= period.from && dream.createdAt < shiftDay(period.to, 1)

/** Drops choices that the collection has no tag for, so nothing selected points at nothing. */
export const validSelection = (selection: Selection, dreams: ReadonlyArray<Dream>): Selection => {
  const known = new Set(dreams.flatMap((dream) => dream.tags))
  const keep = (tag: string): boolean => known.has(tag)
  return {
    ...selection,
    include: selection.include.filter(keep),
    exclude: selection.exclude.filter(keep),
    focus: selection.focus !== null && known.has(selection.focus) ? selection.focus : null,
    split: selection.split !== null && known.has(selection.split) ? selection.split : null
  }
}

export interface TagCount {
  readonly tag: string
  readonly count: number
}

/** Two tags and the number of dreams that carry both. */
export interface TagLink {
  readonly a: string
  readonly b: string
  readonly count: number
}

export interface TagNode extends TagCount {
  readonly x: number
  readonly y: number
  readonly r: number
  /** Where the label sits and how it is shortened to fit there. */
  readonly label: string
  readonly lx: number
  readonly ly: number
  readonly anchor: "start" | "middle" | "end"
}

export interface TagGraph {
  readonly nodes: ReadonlyArray<TagNode>
  readonly links: ReadonlyArray<TagLink>
  /** Every tag, most used first: the same counts the map draws. */
  readonly ranked: ReadonlyArray<TagCount>
  readonly allLinks: ReadonlyArray<TagLink>
}

/** The map stays readable: at most this many of the most-used tags are drawn. */
export const MAP_TAGS = 12
const VIEW_W = 360
const VIEW_H = 280
const CX = VIEW_W / 2
const CY = VIEW_H / 2
const RX = 80
const RY = 86
const LABEL_FONT = 13

/** One decimal keeps the markup small without visible steps. */
export const at = (value: number): string => (Math.round(value * 10) / 10).toString()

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

/** The tags on the dreams themselves and the lines between those that share a dream. */
export const buildGraph = (dreams: ReadonlyArray<Dream>, selected: string | null): TagGraph => {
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
export const partnersOf = (links: ReadonlyArray<TagLink>, tag: string): ReadonlyArray<TagCount> =>
  links
    .filter((link) => link.a === tag || link.b === tag)
    .map((link) => ({ tag: link.a === tag ? link.b : link.a, count: link.count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))

export interface Share {
  readonly count: number
  readonly total: number
  /** Whole percent, or null when there is nothing to take a share of. */
  readonly percent: number | null
}

export const shareOf = (count: number, total: number): Share => ({ count, total, percent: total === 0 ? null : Math.round((count * 100) / total) })

export const percentText = (share: Share): string => (share.percent === null ? "unavailable" : `${share.percent}%`)

export const countText = (count: number, noun = "dream"): string => `${count} ${count === 1 ? noun : `${noun}s`}`

/** A share built on fewer dreams than this says so. */
const SMALL = 5

export const isSmall = (share: Share): boolean => share.total > 0 && share.total < SMALL

/** How far one dream moves a share: the smallest step the numbers can take. */
export const oneDreamPoints = (total: number): number => (total === 0 ? 0 : Math.round(1000 / total) / 10)

/** One side of a comparison: dreams with or without the split tag. */
export interface GroupStat {
  readonly group: Group
  readonly dreams: ReadonlyArray<Dream>
  /** The group's dreams that carry the focus tag. */
  readonly tagged: ReadonlyArray<Dream>
  readonly share: Share
}

/**
 * The comparison at the heart of Patterns: how large a share of each group
 * carries the focus tag. With no split tag there is one group of everything.
 */
export const compareBy = (dreams: ReadonlyArray<Dream>, focus: string, split: string | null): ReadonlyArray<GroupStat> => {
  const side = (group: Group, members: ReadonlyArray<Dream>): GroupStat => {
    const tagged = members.filter((dream) => dream.tags.includes(focus))
    return { group, dreams: members, tagged, share: shareOf(tagged.length, members.length) }
  }
  if (split === null) return [side("with", dreams)]
  return [
    side("with", dreams.filter((dream) => dream.tags.includes(split))),
    side("without", dreams.filter((dream) => !dream.tags.includes(split)))
  ]
}

export interface Bucket {
  readonly from: number
  /** Exclusive end. */
  readonly to: number
  readonly label: string
}

/**
 * Equal buckets covering a period from its first day: single days for a week,
 * weeks up to half a year, months beyond. At most a few dozen, so the chart
 * stays legible on a phone.
 */
export const bucketsOf = (period: Period): ReadonlyArray<Bucket> => {
  const size = period.days <= 7 ? 1 : period.days <= 182 ? 7 : 30
  const buckets: Array<Bucket> = []
  let end = shiftDay(period.to, 1)
  while (end > period.from) {
    const from = Math.max(period.from, shiftDay(end, -size))
    buckets.unshift({
      from,
      to: end,
      label: size === 1 ? formatDay(from) : size === 30 ? formatMonth(from) : `Week of ${formatDay(from)}`
    })
    end = from
  }
  return buckets
}

export const countIn = (dreams: ReadonlyArray<Dream>, bucket: Bucket): number =>
  dreams.filter((dream) => dream.createdAt >= bucket.from && dream.createdAt < bucket.to).length

export interface Analysis {
  readonly selection: Selection
  /** The whole collection with content. */
  readonly all: ReadonlyArray<Dream>
  /** The collection inside the period: map, list and every denominator come from these. */
  readonly eligible: ReadonlyArray<Dream>
  readonly period: Period
  readonly previous: Period
  readonly inPrevious: ReadonlyArray<Dream>
  /** The eligible dreams that also satisfy the tag combination. */
  readonly matching: ReadonlyArray<Dream>
  readonly graph: TagGraph
  readonly groups: ReadonlyArray<GroupStat>
  readonly previousGroups: ReadonlyArray<GroupStat>
  readonly buckets: ReadonlyArray<Bucket>
}

/** One pass over one collection: every view and every count reads from this. */
export const analyse = (all: ReadonlyArray<Dream>, chosen: Selection): Analysis | null => {
  const selection = validSelection(chosen, all)
  const period = periodOf(all, selection.range)
  if (period === null) return null
  const previous = periodBefore(period)
  const eligible = all.filter((dream) => inPeriod(dream, period))
  const inPrevious = all.filter((dream) => inPeriod(dream, previous))
  const matching = eligible.filter((dream) => matches(dream, selection))
  const previousMatching = inPrevious.filter((dream) => matches(dream, selection))
  const focus = selection.focus ?? ""
  return {
    selection,
    all,
    eligible,
    period,
    previous,
    inPrevious,
    matching,
    graph: buildGraph(matching, selection.focus),
    groups: selection.focus === null ? [] : compareBy(matching, focus, selection.split),
    previousGroups: selection.focus === null ? [] : compareBy(previousMatching, focus, selection.split),
    buckets: bucketsOf(period)
  }
}

/** What the comparison says, in plain words, including what it cannot say. */
export const explain = (analysis: Analysis): ReadonlyArray<string> => {
  const { groups, selection } = analysis
  if (selection.focus === null) return []
  const focus = selection.focus
  const split = selection.split
  if (split === null) {
    const [only] = groups
    return only === undefined || only.share.total === 0
      ? ["No dreams in this period, so there is no share to show."]
      : [`${percentText(only.share)} of ${countText(only.share.total)} in this period are tagged ${focus}.`]
  }
  const withSplit = groups.find((group) => group.group === "with")
  const without = groups.find((group) => group.group === "without")
  if (withSplit === undefined || without === undefined) return []
  const notes: Array<string> = []
  if (withSplit.share.total === 0 || without.share.total === 0) {
    const empty = withSplit.share.total === 0 ? `with ${split}` : `without ${split}`
    notes.push(`No dreams ${empty} in this period, so that group's share is unavailable and nothing can be compared.`)
  } else {
    const a = withSplit.share.percent ?? 0
    const b = without.share.percent ?? 0
    if (a === b) notes.push(`Both groups are at ${a}%: ${focus} is as common with ${split} as without it in this period.`)
    else notes.push(`${a}% of dreams with ${split} are tagged ${focus}, against ${b}% without: a difference of ${Math.abs(a - b)} points.`)
    for (const group of groups) {
      if (isSmall(group.share)) {
        notes.push(`Only ${countText(group.share.total)} ${group.group === "with" ? `with ${split}` : `without ${split}`}: one dream moves that share by about ${oneDreamPoints(group.share.total)} points, so the difference is uncertain.`)
      }
    }
  }
  notes.push(`Tags record what was written down together. They do not show that ${split} causes ${focus}, or the other way round.`)
  return notes
}

export const periodText = (period: Period): string => `${formatDay(period.from)} – ${formatDay(period.to)}`
