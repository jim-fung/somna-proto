/**
 * Sleep sessions, grouped from the journal and the trainer collection.
 *
 * Pure: nothing here reads the clock or stores anything. A dream or a practice
 * belongs to the sleep it fell in. A recorded session (a bedtime and wake time,
 * or a nap) wins over the shared sleep hours, and a manual assignment wins over
 * both. Nothing is ever placed in two sessions.
 *
 * The basis of an automatic night is one choice for the whole account, so every
 * phone groups a journal the same way: a time zone and sleep hours, kept as one
 * item of kind `plan` with the reserved id `plan:sleep` and the values
 * `[zone, start, end]` (see `sleepBasis`). Until the person confirms it, nights
 * follow fixed hours of 23:00 to 07:00 on the UTC clock. The device's own zone is
 * only how times are shown.
 *
 * Ids and conventions (also what the Sessions screen writes):
 * - A recorded session is an item of kind `session`: `at` is when sleep
 *   started, `endAt` when it ended, `note` an optional short label such as
 *   "Nap". Its id is its own and never changes.
 * - An automatic night has the id `auto:<date the night started, in the basis
 *   zone>`. It is derived from the calendar, so it stays the same when an
 *   earlier dream is added to the night.
 * - A manual assignment is an item of kind `assignment` with `sessionId` set:
 *   `assignment:dream:<dream id>` with `dreamId`, or
 *   `assignment:practice:<practice id>`. Writing it with `deleted: true`
 *   lets the dream or practice fall back where its time puts it.
 * - Answers are never touched: they stay with their dream.
 */
import type { Dream } from "../domain/Dream.ts"
import type { TrainingItem } from "../../../../packages/domain/src/training.ts"
import { defaultSleepHours, minutesOfDay, type ClockTime, type SleepHours } from "../../../../packages/ui/src/index.ts"

// ---- The shared basis of automatic nights ----------------------------------------------------

/** The reserved id of the one item that holds the account's sleep zone and hours. */
export const sleepBasisId = "plan:sleep"

/** A time zone and sleep hours, with whether the person confirmed them. */
export interface SleepBasis {
  readonly zone: string
  readonly hours: SleepHours
  readonly confirmed: boolean
}

/** Hours of 23:00 to 07:00 on the UTC clock: the same on every device, whatever their settings. */
export const fallbackSleepBasis: SleepBasis = { zone: "UTC", hours: defaultSleepHours, confirmed: false }

const formatters = new Map<string, Intl.DateTimeFormat | null>()

/** Whether the browser knows a time zone by that name. */
export const zoneSupported = (zone: string): boolean => {
  if (zone === "" || formatters.get(zone) === null) return false
  if (!formatters.has(zone)) {
    try {
      formatters.set(zone, new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))
    } catch {
      formatters.set(zone, null)
    }
  }
  return formatters.get(zone) != null
}

interface Wall {
  readonly year: number
  readonly month: number
  /** The day of the month, 1 to 31. */
  readonly day: number
  readonly minutes: number
}

/** The wall clock in a zone: the calendar day and the minutes since midnight. */
const wallOf = (zone: string, epoch: number): Wall => {
  if (!zoneSupported(zone)) throw new RangeError("Unknown sleep zone")
  const parts = formatters.get(zone)!.formatToParts(new Date(epoch))
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value)
  return { year: read("year"), month: read("month"), day: read("day"), minutes: read("hour") * 60 + read("minute") }
}

/** The zone's offset from UTC in minutes at an instant, to the minute. */
const offsetAt = (zone: string, epoch: number): number => {
  const wall = wallOf(zone, epoch)
  return Date.UTC(wall.year, wall.month - 1, wall.day, 0, wall.minutes) / 60_000 - Math.floor(epoch / 60_000)
}

/**
 * The instant a wall-clock time names in a zone. A time the clocks skipped
 * over is read on the earlier offset, which lands after the gap; a time the
 * clocks repeated takes its first occurrence. Either way every device gets
 * the same instant.
 */
const instantAt = (zone: string, year: number, month: number, day: number, minutes: number): number => {
  const wall = Date.UTC(year, month - 1, day, 0, minutes)
  const dayMs = 86_400_000
  const earlyOffset = offsetAt(zone, wall - dayMs)
  const lateOffset = offsetAt(zone, wall + dayMs)
  const first = wall - earlyOffset * 60_000
  if (earlyOffset === lateOffset || offsetAt(zone, first) === earlyOffset) return first
  const second = wall - lateOffset * 60_000
  return offsetAt(zone, second) === lateOffset ? second : first
}

/** The saved sleep zone and hours, or the fixed fallback when they were never confirmed or cannot be read. */
export const sleepBasis = (items: ReadonlyArray<TrainingItem>): SleepBasis => {
  const item = items.find((entry) => entry.id === sleepBasisId && entry.kind === "plan" && entry.deleted !== true)
  const values = item?.values
  if (!values || values.length !== 3 || !zoneSupported(values[0])) return fallbackSleepBasis
  const [zone, start, end] = values
  const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/
  if (!clock.test(start) || !clock.test(end)) return fallbackSleepBasis
  return { zone, hours: { start, end }, confirmed: true }
}

/** The item that confirms a basis for every device. */
export const sleepBasisItem = (basis: SleepBasis, now: number): TrainingItem => ({
  id: sleepBasisId,
  kind: "plan",
  at: now,
  updatedAt: now,
  values: [basis.zone, basis.hours.start, basis.hours.end]
})

/** One sleep period and what fell inside it, each list in time order. */
export interface SleepGroup {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly dreamIds: ReadonlyArray<string>
  readonly practiceIds: ReadonlyArray<string>
  /** Recorded by the person, as opposed to made from the configured hours. */
  readonly recorded: boolean
  /** The label kept with a recorded session, when there is one. */
  readonly note: string | null
  /** UTC offsets in minutes at the start and the end: they differ when the clocks changed in between. */
  readonly offsetStart: number
  readonly offsetEnd: number
}

/** What can be placed in a session. */
export interface Member {
  readonly kind: "dream" | "practice"
  readonly id: string
  readonly at: number
}

interface Window {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly recorded: boolean
  readonly note: string | null
}

const pad = (value: number): string => String(value).padStart(2, "0")

const dayKey = (date: Date): string => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`

/** A local wall-clock time on a calendar day; days outside the month roll over as expected. */
const local = (year: number, month: number, day: number, minutes: number): Date =>
  new Date(year, month, day, Math.floor(minutes / 60), minutes % 60)

const utcOffset = (zone: string, epoch: number): number => offsetAt(zone, epoch)

/**
 * The sleep window around an instant in the basis zone, or null when the
 * instant is outside it. A window that crosses midnight is anchored on the
 * evening it started: 03:12 belongs to the night that began at 23:00 the day
 * before. Boundaries are real instants, so a night shortened or lengthened by a
 * clock change keeps its true length.
 */
const nightAt = (basis: SleepBasis, year: number, month: number, day: number): Window | null => {
  const { zone, hours } = basis
  const from = minutesOfDay(hours.start)
  const to = minutesOfDay(hours.end)
  if (from === to) return null
  const start = instantAt(zone, year, month, day, from)
  const end = instantAt(zone, year, month, from > to ? day + 1 : day, to)
  if (end <= start) return null
  const date = wallOf(zone, start)
  return { id: `auto:${date.year}-${pad(date.month)}-${pad(date.day)}`, start, end, recorded: false, note: null }
}

const automaticWindow = (basis: SleepBasis, at: number): Window | null => {
  const { year, month, day } = wallOf(basis.zone, at)
  for (const date of [day, day - 1]) {
    const night = nightAt(basis, year, month, date)
    if (night && night.start <= at && at < night.end) return night
  }
  return null
}

/** `dream:<id>` or `practice:<id>`: how the screen names what can be placed. */
export const memberKey = (kind: Member["kind"], id: string): string => `${kind}:${id}`

/** What a manual assignment moves, by the convention above: `dream:<id>`, `practice:<id>`, or null. */
const assignmentKey = (item: TrainingItem): string | null =>
  item.dreamId !== undefined
    ? memberKey("dream", item.dreamId)
    : /^assignment:practice:[\w.:-]{1,180}$/.test(item.id)
      ? memberKey("practice", item.id.slice("assignment:practice:".length))
      : null

/** The recorded sessions among the items, earliest first. A session without an end after its start is ignored. */
const recordedWindows = (items: ReadonlyArray<TrainingItem>): Array<Window> =>
  items
    .filter((item) => item.kind === "session" && item.deleted !== true && item.endAt !== undefined && item.endAt > item.at)
    .map((item) => ({ id: item.id, start: item.at, end: item.endAt as number, recorded: true, note: item.note ?? null }))
    .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1))

/** Every dream and every practice, in time order. Answers, plans and assignments are not placed. */
const membersOf = (dreams: ReadonlyArray<Pick<Dream, "id" | "createdAt">>, items: ReadonlyArray<TrainingItem>): Array<Member> =>
  [
    ...dreams.map((dream) => ({ kind: "dream" as const, id: dream.id, at: dream.createdAt })),
    ...items
      .filter((item) => item.kind === "practice" && item.deleted !== true)
      .map((item) => ({ kind: "practice" as const, id: item.id, at: item.at })),
  ].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

/**
 * Groups dreams and practice into sleep sessions, earliest first.
 *
 * Placement, strongest first: a manual assignment, then a recorded session
 * that contains the time, then the shared sleep hours in their zone (`sleepBasis`
 * of the same items). `hours` is kept for callers and groups nothing, so every
 * device agrees. A dream or practice
 * outside every session is in no group; it is never forced into one.
 */
export const sleepGroups = (
  dreams: ReadonlyArray<Pick<Dream, "id" | "createdAt">>,
  items: ReadonlyArray<TrainingItem>,
  _hours: SleepHours,
): ReadonlyArray<SleepGroup> => {
  const basis = sleepBasis(items)
  const recorded = recordedWindows(items)
  const windows = new Map<string, Window>()
  for (const window of recorded) windows.set(window.id, window)
  const members = membersOf(dreams, items)

  // Where the time alone puts each one.
  const natural = new Map<string, string>()
  for (const member of members) {
    const explicit = recorded.find((window) => member.at >= window.start && member.at < window.end)
    if (explicit !== undefined) {
      natural.set(memberKey(member.kind, member.id), explicit.id)
      continue
    }
    const night = automaticWindow(basis, member.at)
    if (night !== null) {
      if (!windows.has(night.id)) windows.set(night.id, night)
      natural.set(memberKey(member.kind, member.id), night.id)
    }
  }

  // Manual assignments. For a target with more than one, the latest written wins.
  const assigned = new Map<string, { sessionId: string; updatedAt: number }>()
  for (const item of items) {
    if (item.kind !== "assignment" || item.deleted === true || item.sessionId === undefined) continue
    const key = assignmentKey(item)
    if (key === null) continue
    const known = assigned.get(key)
    if (known === undefined || known.updatedAt <= item.updatedAt) assigned.set(key, { sessionId: item.sessionId, updatedAt: item.updatedAt })
  }

  const placed = new Map<string, { dreams: Array<Member>; practice: Array<Member> }>()
  const seat = (member: Member, sessionId: string) => {
    const group = placed.get(sessionId) ?? { dreams: [], practice: [] }
    group[member.kind === "dream" ? "dreams" : "practice"].push(member)
    placed.set(sessionId, group)
  }
  for (const member of members) {
    const key = memberKey(member.kind, member.id)
    const manual = assigned.get(key)
    // A correction can be the only remaining link to an automatic night.
    if (manual && !windows.has(manual.sessionId) && /^auto:\d{4}-\d{2}-\d{2}$/.test(manual.sessionId)) {
      const [year, month, day] = manual.sessionId.slice(5).split("-").map(Number)
      const night = nightAt(basis, year, month, day)
      if (night?.id === manual.sessionId) windows.set(night.id, night)
    }
    if (manual !== undefined && windows.has(manual.sessionId)) {
      seat(member, manual.sessionId)
      continue
    }
    const own = natural.get(key)
    if (own !== undefined) seat(member, own)
  }

  // A night everything was moved out of is not shown. A recorded session is, even when empty, until it is cleared.
  return [...windows.values()]
    .filter((window) => window.recorded || placed.has(window.id))
    .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1))
    .map((window) => {
      const group = placed.get(window.id)
      return {
        id: window.id,
        start: window.start,
        end: window.end,
        dreamIds: (group?.dreams ?? []).map((member) => member.id),
        practiceIds: (group?.practice ?? []).map((member) => member.id),
        recorded: window.recorded,
        note: window.note,
        offsetStart: utcOffset(basis.zone, window.start),
        offsetEnd: utcOffset(basis.zone, window.end),
      }
    })
}

/** What a live manual assignment places, as member keys. A cleared assignment is the latest write for its target and lifts the mark. */
export const manualAssignments = (items: ReadonlyArray<TrainingItem>): ReadonlySet<string> => {
  const latest = new Map<string, { written: number; live: boolean }>()
  for (const item of items) {
    if (item.kind !== "assignment") continue
    const key = assignmentKey(item)
    if (key === null) continue
    const known = latest.get(key)
    const live = item.deleted !== true && item.sessionId !== undefined
    if (known === undefined || known.written <= item.updatedAt) latest.set(key, { written: item.updatedAt, live })
  }
  return new Set([...latest].filter(([, entry]) => entry.live).map(([key]) => key))
}

/** Whether two instants fall on the same local calendar day. */
export const sameLocalDay = (a: number, b: number): boolean => dayKey(new Date(a)) === dayKey(new Date(b))

/** The dreams and the practice that are in no sleep session. */
export const ungrouped = (
  dreams: ReadonlyArray<Dream>,
  items: ReadonlyArray<TrainingItem>,
  groups: ReadonlyArray<SleepGroup>,
): { dreams: ReadonlyArray<string>; practice: ReadonlyArray<string> } => {
  const inDreams = new Set(groups.flatMap((group) => [...group.dreamIds]))
  const inPractice = new Set(groups.flatMap((group) => [...group.practiceIds]))
  return {
    dreams: dreams.map((dream) => dream.id).filter((id) => !inDreams.has(id)),
    practice: items.filter((item) => item.kind === "practice" && item.deleted !== true).map((item) => item.id).filter((id) => !inPractice.has(id)),
  }
}

// ---- Local time, for the screen ---------------------------------------------------------------

/** The device's time zone, as the browser names it. */
export const zoneName = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

/** `YYYY-MM-DDTHH:MM` in local time, the value of a `datetime-local` input. */
export const toLocalInput = (epoch: number): string => {
  const date = new Date(epoch)
  return `${dayKey(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** The instant a `datetime-local` value names in local time, or null when it is empty or not a date. */
export const fromLocalInput = (value: string): number | null => {
  if (value === "") return null
  const epoch = new Date(value).getTime()
  return Number.isNaN(epoch) ? null : epoch
}

/**
 * The start of the configured sleep that holds `now`: today's, or yesterday's
 * when it crosses midnight. It is for the Record form only, so it goes by this
 * device's zone, the one the form is filled in with.
 */
export const sleepStartNear = (hours: SleepHours, now: number): number | null => {
  const zone = zoneName()
  const window = zoneSupported(zone) ? automaticWindow({ zone, hours, confirmed: false }, now) : null
  if (window !== null) return window.start
  // Record a past interval. The prefilled end of this form is now.
  const date = new Date(now)
  const from = minutesOfDay(hours.start)
  if (from === minutesOfDay(hours.end)) return null
  const today = local(date.getFullYear(), date.getMonth(), date.getDate(), from).getTime()
  return today < now ? today : local(date.getFullYear(), date.getMonth(), date.getDate() - 1, from).getTime()
}

/** `HH:MM` in local time. */
export const clockOf = (epoch: number): ClockTime => {
  const date = new Date(epoch)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Whole hours and minutes, as in `8 h 05 min` or `40 min`. */
export const formatDuration = (ms: number): string => {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return hours === 0 ? `${rest} min` : `${hours} h ${pad(rest)} min`
}
