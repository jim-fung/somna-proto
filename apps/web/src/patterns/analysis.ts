import { instantAt, wallOf, zoneSupported } from "../domain/Calendar.ts"
import type { Dream } from "../domain/Dream.ts"
import type { DreamTags } from "../journal/Queries.ts"
import type { Group, Mode, RangeDays, Selection, Window } from "./messages.ts"

/**
 * Everything Patterns counts. Pure functions over one set of dreams: the
 * personal journal or the fictional samples. Each result names the dreams it
 * was made from, so every number can be traced to its sources.
 *
 * Tags are counted, chosen and remembered by key, which a rename or a merge
 * never changes. A label is only how a key reads today.
 */

const once = (names: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(names)]

/**
 * What each tag really is, and what it is called now. `follow` gives the key
 * behind a stored name, a key or a current label. `label` gives the current
 * label of a key. Each is the name itself when nothing is known.
 */
export interface Identity {
  readonly follow: (name: string) => string
  readonly label: (key: string) => string
  /** The keys of one dream's tags, each once. */
  readonly keysOf: (dream: Dream) => ReadonlyArray<string>
}

/** With no identities, every tag is its own key and label: the samples, or a journal that has not said. */
export const identityOf = (tags: ReadonlyArray<DreamTags>): Identity => {
  const byDream = new Map<string, ReadonlyArray<string>>()
  const key = new Map<string, string>()
  const label = new Map<string, string>()
  for (const entry of tags) {
    byDream.set(entry.id, once(entry.tags.map((tag) => tag.key)))
    for (const tag of entry.tags) {
      if (!key.has(tag.name)) key.set(tag.name, tag.key)
      if (!key.has(tag.key)) key.set(tag.key, tag.key)
      if (!key.has(tag.label)) key.set(tag.label, tag.key)
      if (!label.has(tag.key)) label.set(tag.key, tag.label)
    }
  }
  return {
    follow: (name) => key.get(name) ?? name,
    label: (name) => label.get(name) ?? name,
    keysOf: (dream) => byDream.get(dream.id) ?? once(dream.tags)
  }
}

export const DAY_MS = 86_400_000
const shiftDay = (time: number, days: number, zone: string) => {
  const { year, month, day } = wallOf(zone, time)
  const shifted = instantAt(zone, year, month, day + days, 0)
  // A date-line jump can skip a whole date. Always advance a backwards bucket.
  return days < 0 && shifted >= time ? instantAt(zone, year, month, day + days - 1, 0) : shifted
}

/** Dreams that read as an entry: words, a tag or a voice note. */
export const hasContent = (dream: Dream): boolean => !!(dream.text || dream.tags.length || dream.voice)

/**
 * Content every device of the account can see: the person's own words or
 * tags, or an approved suggestion that has not expired in the cloud. Only
 * these dreams are compared, so a count means the same on each device.
 */
export const sharedContent = (dream: Dream): boolean =>
  !!(dream.text || dream.tags.length || (dream.voice && !dream.voice.localOnly))

/**
 * A dream whose only content is an approved suggestion that expired in the
 * cloud and now survives on this phone alone. It stays in the journal, and
 * out of every comparison, until the person adds words or a tag to it.
 */
export const localOnlyDream = (dream: Dream): boolean => hasContent(dream) && !sharedContent(dream)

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

/** Midnight bounds in the calendar that owns the selection. */
export interface Period {
  readonly zone: string
  readonly from: number
  readonly to: number
  readonly days: number
}

export const zoneOf = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
const pad = (value: number): string => String(value).padStart(2, "0")

export const isoDay = (time: number, zone = zoneOf()): string => {
  const { year, month, day } = wallOf(zone, time)
  return `${year}-${pad(month)}-${pad(day)}`
}

export const dayOf = (date: string, zone = zoneOf()): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match || Number(match[1]) < 1000 || !zoneSupported(zone)) return null
  const time = instantAt(zone, Number(match[1]), Number(match[2]), Number(match[3]), 0)
  return isoDay(time, zone) === date ? time : null
}

const labelFor = (period: Period, time: number, month = false) => new Intl.DateTimeFormat("en-GB", {
  timeZone: period.zone, day: month ? undefined : "numeric", month: month ? "short" : "long", year: "numeric"
}).format(time)

/**
 * The period of a hand-chosen range, counted in the zone the range names so
 * the same dates keep the same days. The two dates may be given in either
 * order, and the same date twice is one day. Null for a date that is not one.
 */
export const windowOf = (window: Window): Period | null => {
  const zone = window.zone ?? zoneOf()
  const from = dayOf(window.from, zone)
  const to = dayOf(window.to, zone)
  if (from === null || to === null) return null
  const first = Math.min(from, to)
  const last = Math.max(from, to)
  return { zone, from: first, to: last, days: Math.round((last - first) / DAY_MS) + 1 }
}

/**
 * The period looked at: a hand-chosen range when there is one, else the last
 * `days` days ending on the newest dream's day, or the whole span from the
 * oldest to the newest dream. The newest dream, not today, is the anchor, so
 * the samples keep their own dates.
 */
export const periodOf = (dreams: ReadonlyArray<Dream>, days: RangeDays, custom?: Window | null, zone = zoneOf()): Period | null => {
  if (custom) {
    const chosen = windowOf(custom)
    if (chosen !== null) return chosen
  }
  if (dreams.length === 0) return null
  let first = Infinity
  let last = -Infinity
  for (const dream of dreams) {
    first = Math.min(first, dream.createdAt)
    last = Math.max(last, dream.createdAt)
  }
  const to = shiftDay(last, 0, zone)
  const from = days ? shiftDay(to, 1 - days, zone) : shiftDay(first, 0, zone)
  return { zone, from, to, days: days || Math.round((to - from) / DAY_MS) + 1 }
}

/** The period of the same length just before another one. */
export const periodBefore = (period: Period): Period => ({
  zone: period.zone,
  from: shiftDay(period.from, -period.days, period.zone),
  to: shiftDay(period.from, -1, period.zone),
  days: period.days
})

const inside = (period: Period) => {
  const until = shiftDay(period.to, 1, period.zone)
  return (dream: Dream) => dream.createdAt >= period.from && dream.createdAt < until
}

/** A choice after the catalogue is applied: what became of each chosen tag is said, not assumed. */
export interface Resolved {
  readonly selection: Selection
  /** A chosen tag that was joined into another, so the choice now follows the other one and may match more dreams. */
  readonly merged: ReadonlyArray<{ readonly from: string; readonly to: string }>
  /** A chosen tag that no dream here carries any more, so it was left out. */
  readonly dropped: ReadonlyArray<string>
}

/**
 * Carries the chosen tags across renames and merges, and leaves out those
 * the collection no longer has, so nothing selected points at nothing. A
 * rename changes only the label, so the choice, the mode and the counts stay.
 */
export const resolveSelection = (chosen: Selection, identity: Identity, keyed?: ReadonlyArray<Dream>): Resolved => {
  const merged = new Map<string, string>()
  const carry = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
    once(names.map((name) => {
      const to = identity.follow(name)
      if (to !== name) merged.set(name, to)
      return to
    }))
  const one = (name: string | null): string | null => {
    if (name === null) return null
    const to = identity.follow(name)
    if (to !== name) merged.set(name, to)
    return to
  }
  const focus = one(chosen.focus)
  const split = one(chosen.split)
  const carried: Selection = { ...chosen, include: carry(chosen.include), exclude: carry(chosen.exclude), focus, split }
  const selection = keyed ? validSelection(carried, keyed) : carried
  const isKey = (name: string | null): name is string => name !== null
  const chosenKeys = new Set([...carried.include, ...carried.exclude, focus, split].filter(isKey))
  const keptKeys = new Set([...selection.include, ...selection.exclude, selection.focus, selection.split].filter(isKey))
  return {
    selection,
    merged: Array.from(merged, ([from, to]) => ({ from, to })).filter(({ to }) => keptKeys.has(to)),
    dropped: Array.from(chosenKeys).filter((name) => !keptKeys.has(name))
  }
}

/** What became of the chosen tags, in words: any broadening is explained rather than silent. */
export const noticesOf = (resolved: Resolved, label: (key: string) => string): ReadonlyArray<string> => {
  const joined = new Set(resolved.merged.map(({ from }) => from))
  return [
    ...resolved.merged.map(({ from, to }) =>
      `${from} is now part of ${label(to)}. The choice follows ${label(to)}, which may match more dreams.`),
    ...Array.from(new Set(resolved.dropped.filter((name) => !joined.has(name))))
      .map((name) => `Nothing here is tagged ${label(name)} any more, so it was left out of the choice.`)
  ]
}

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

const place = (nodes: ReadonlyArray<TagCount>, label: (key: string) => string): ReadonlyArray<TagNode> => {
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
      label: fit(label(node.tag), room)
    }
  })
}

/** The tags on the dreams themselves and the lines between those that share a dream. */
export const buildGraph = (
  dreams: ReadonlyArray<Dream>,
  selected: string | null,
  label: (key: string) => string = (key) => key
): TagGraph => {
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
  const nodes = place(chain(ranked.filter((node) => shown.has(node.tag)), links), label)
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
  const size = period.days <= 7 ? 1 : period.days <= 182 ? 7 : Math.max(30, Math.ceil(period.days / 48))
  const buckets: Array<Bucket> = []
  let end = shiftDay(period.to, 1, period.zone)
  while (end > period.from) {
    const from = Math.max(period.from, shiftDay(end, -size, period.zone))
    buckets.unshift({
      from,
      to: end,
      label: size === 1 ? labelFor(period, from) : size >= 30 ? labelFor(period, from, true) : `Week of ${labelFor(period, from)}`
    })
    end = from
  }
  return buckets
}

export const countIn = (dreams: ReadonlyArray<Dream>, bucket: Bucket): number =>
  dreams.filter((dream) => dream.createdAt >= bucket.from && dream.createdAt < bucket.to).length

/** One hand-chosen range with its own denominator and sources. */
export interface WindowStat {
  readonly period: Period
  /** Every dream in the range: what a share of it is taken of. */
  readonly eligible: ReadonlyArray<Dream>
  /** The eligible dreams that also satisfy the tag choice. */
  readonly matching: ReadonlyArray<Dream>
  /** The share of the range that satisfies the tag choice. Null percent when the range is empty. */
  readonly share: Share
}

/** Two ranges compared with each other, each counted on its own. */
export interface Windows {
  readonly first: WindowStat
  readonly second: WindowStat
  /** Whole days that lie in neither range. Zero when they meet or overlap. */
  readonly between: number
}

export interface Analysis {
  /** The tags are keys: stable through a rename or a merge. Show them through `label`. */
  readonly selection: Selection
  /** The zone every range's days are counted in. */
  readonly zone: string
  /** Set when a second range is chosen. */
  readonly windows: Windows | null
  /** The current label of a tag key. */
  readonly label: (key: string) => string
  /** What a rename, a merge or a removal did to the chosen tags. */
  readonly notices: ReadonlyArray<string>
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
export const analyse = (all: ReadonlyArray<Dream>, chosen: Selection, identity: Identity): Analysis | null => {
  const keyed = all.filter(sharedContent).map((dream) => ({ ...dream, tags: identity.keysOf(dream) }))
  const resolved = resolveSelection(chosen, identity, keyed)
  const selection = resolved.selection
  const period = periodOf(keyed, selection.range, selection.custom, selection.basis ?? zoneOf())
  if (period === null) return null
  const previous = periodBefore(period)
  const eligible = keyed.filter(inside(period))
  const inPrevious = keyed.filter(inside(previous))
  const matching = eligible.filter((dream) => matches(dream, selection))
  const previousMatching = inPrevious.filter((dream) => matches(dream, selection))
  const focus = selection.focus ?? ""
  // Each range is counted on its own: its denominator is its own dreams, never the other range's.
  const stat = (range: Period): WindowStat => {
    const inRange = keyed.filter(inside(range))
    const found = inRange.filter((dream) => matches(dream, selection))
    return { period: range, eligible: inRange, matching: found, share: shareOf(found.length, inRange.length) }
  }
  const secondPeriod = selection.second === null ? null : windowOf(selection.second)
  return {
    selection,
    zone: zoneOf(),
    windows: secondPeriod === null
      ? null
      : {
          first: stat(period),
          second: stat(secondPeriod),
          between: Math.max(0, Math.round((Math.max(period.from, secondPeriod.from) -
            Math.min(shiftDay(period.to, 1, period.zone), shiftDay(secondPeriod.to, 1, secondPeriod.zone))) / DAY_MS))
        },
    label: identity.label,
    notices: noticesOf(resolved, identity.label),
    all: keyed,
    eligible,
    period,
    previous,
    inPrevious,
    matching,
    graph: buildGraph(matching, selection.focus, identity.label),
    groups: selection.focus === null ? [] : compareBy(matching, focus, selection.split),
    previousGroups: selection.focus === null ? [] : compareBy(previousMatching, focus, selection.split),
    buckets: bucketsOf(period)
  }
}

/** What the comparison says, in plain words, including what it cannot say. */
export const explain = (analysis: Analysis): ReadonlyArray<string> => {
  const { groups, selection } = analysis
  if (selection.focus === null) return []
  const focus = analysis.label(selection.focus)
  const split = selection.split === null ? null : analysis.label(selection.split)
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

/** Dates, buckets and filters share the same counting zone. */
export const periodText = (period: Period): string =>
  period.from === period.to ? labelFor(period, period.from) : `${labelFor(period, period.from)} – ${labelFor(period, period.to)}`
