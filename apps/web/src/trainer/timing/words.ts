import { formatDay, formatWeekday } from "../../domain/Dream.ts"
import { TrainingRecord } from "../../../../../packages/domain/src/training.ts"
import {
  type ClockFace,
  type PlanKind,
  type TimingPlan,
  type TimingState,
  upcoming,
  isSuggestion,
  scheduleLabel,
  techniqueLabel
} from "./plan.ts"

/**
 * The words of the Timing tools: what a plan says, when it next comes due,
 * and what a person would set in their phone's Clock app. Pure functions.
 */

const DAY_MS = 86_400_000

const dayStart = (at: number): number => new Date(new Date(at).getFullYear(), new Date(at).getMonth(), new Date(at).getDate()).getTime()

export const formatTime = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })

/** Today, Tomorrow, or the weekday and date, with the time. */
export const formatWhen = (at: number, now: number): string => {
  const days = Math.round((dayStart(at) - dayStart(now)) / DAY_MS)
  const time = formatTime(at)
  if (days === 0) return `Today ${time}`
  if (days === 1) return `Tomorrow ${time}`
  return `${formatWeekday(at)} ${formatDay(at)} · ${time}`
}

export const zoneLabel = (zone: string | null): string => (zone === null ? "your local time" : zone)

export const faceNote = (face: ClockFace): string | null => {
  switch (face) {
    case "gap":
      return "This time falls in a daylight-saving gap. The local time shown includes the clock change."
    case "twice":
      return "The clock shows this time twice. The first occurrence is used."
    default:
      return null
  }
}

export interface NextText {
  readonly when: string
  readonly note: string | null
}

/** When the plan next comes due, in words, with anything odd about that night. */
export const nextText = (plan: TimingPlan, state: TimingState, now: number, zone: string | null): NextText | null => {
  const next = upcoming(plan, state, now)
  if (next === null) return null
  const offset = new Intl.DateTimeFormat("en-GB", { timeZoneName: "shortOffset" })
    .formatToParts(next.at).find(p => p.type === "timeZoneName")?.value
  const when = [formatWhen(next.at, now), new Date(next.at).toLocaleDateString("en-GB"), zoneLabel(zone), offset].filter(Boolean).join(" · ")
  const note = faceNote(next.face) ?? (next.clockChange ? "The clock changes during this interval. The offset uses elapsed time." : null)
  return { when, note }
}

/** What to set by hand in the phone's Clock app for this plan. Somna never sets it. */
export const clockAdvice = (plan: TimingPlan, state: TimingState, now: number): string | null => {
  if (!isSuggestion(plan)) return null
  const next = upcoming(plan, state, now)
  if (next === null) return null
  return `Set ${formatWhen(next.at, now)} yourself in your phone’s Clock. Recheck the date and repeat days there after any change.`
}

export interface PracticeSummary {
  readonly count: number
  readonly byTechnique: ReadonlyArray<{ readonly label: string; readonly count: number; readonly around: string | null }>
}

/** Practice actually recorded in the last seven days. Deleted and conflicted records are left out. */
export const recentPractice = (records: ReadonlyArray<TrainingRecord>, now: number): PracticeSummary => {
  const items = records
    .filter((record) => record.conflict === undefined && record.item.deleted !== true && record.item.kind === "practice")
    .map((record) => record.item)
    .filter((item) => item.at <= now && item.at > now - 7 * DAY_MS && item.technique !== undefined)
  const groups = new Map<string, number[]>()
  for (const item of items) {
    const date = new Date(item.at)
    const minute = date.getHours() * 60 + date.getMinutes()
    groups.set(item.technique as string, [...(groups.get(item.technique as string) ?? []), minute])
  }
  const byTechnique = Array.from(groups, ([technique, minutes]) => {
    const sorted = [...minutes].sort((a, b) => a - b)
    const middle = sorted[Math.floor(sorted.length / 2)] ?? 0
    return {
      label: techniqueLabel(technique as Parameters<typeof techniqueLabel>[0]),
      count: minutes.length,
      around: sorted.length === 0 ? null : formatTime(dayStart(now) + middle * 60_000)
    }
  }).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
  return { count: items.length, byTechnique }
}

export const kindLabel = (kind: PlanKind): string => {
  switch (kind) {
    case "once":
      return "Once"
    case "clock":
      return "Fixed time"
    case "bedtime":
      return "Before or after bedtime"
  }
}

/** The words on the plan itself. */
export const planLabel = (plan: TimingPlan): string => `${techniqueLabel(plan.technique)} · ${scheduleLabel(plan)}`
