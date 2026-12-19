import { Schema } from "effect"
import { DUE_WINDOW_MS } from "../../../../../packages/domain/src/reminders.ts"
import { Technique } from "../../../../../packages/domain/src/training.ts"

/**
 * Daytime reminders: what is planned, when each plan next comes due, and how
 * the choices are kept. Pure functions; the components do the reading and
 * writing. Nothing here touches a phone's Clock app: plans only tell the
 * person what to set there themselves.
 */

export const ClockTime = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/))
export type ClockTime = typeof ClockTime.Type

/** once: one moment. clock: every day at a clock time. bedtime: minutes before or after the chosen bedtime. */
export const PlanKind = Schema.Literals(["once", "clock", "bedtime"])
export type PlanKind = typeof PlanKind.Type

/**
 * Which days a recurring reminder applies to. The day is the one the evening
 * of the night falls on, so a reminder after midnight still belongs to it.
 */
export const PlanDays = Schema.Literals(["every", "weekdays", "weekends"])
export type PlanDays = typeof PlanDays.Type

export const ClockFace = Schema.Literals(["normal", "gap", "twice"])
export type ClockFace = typeof ClockFace.Type

export const TimingPlan = Schema.Struct({
  id: Schema.String,
  technique: Technique,
  kind: PlanKind,
  days: Schema.optionalKey(PlanDays),
  /** once: the moment, epoch milliseconds. */
  at: Schema.optionalKey(Schema.Number),
  face: Schema.optionalKey(ClockFace),
  timer: Schema.optionalKey(Schema.Boolean),
  remaining: Schema.optionalKey(Schema.Number),
  /** clock: the local time. bedtime: kept on `offset` alone. */
  time: Schema.optionalKey(ClockTime),
  /** bedtime: minutes after the bedtime; negative for before. */
  offset: Schema.optionalKey(Schema.Number),
  /** Left out of background delivery; the reminder still appears while Somna is open. */
  inAppOnly: Schema.optionalKey(Schema.Boolean),
  paused: Schema.Boolean,
  createdAt: Schema.Number
})
export type TimingPlan = typeof TimingPlan.Type

const Done = Schema.Struct({ id: Schema.String, at: Schema.Number })

/** A reminder whose moment passed while Somna could not show it. It earns no credit and is never shown as a cue. */
export const Missed = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  technique: Technique,
  inAppOnly: Schema.optionalKey(Schema.Boolean),
  /** False when the plan was a single moment, which is spent now. */
  recurring: Schema.Boolean
})
export type Missed = typeof Missed.Type

// Later fields are optional so that plans saved by an earlier version still load.
export const TimingState = Schema.Struct({
  /** The bedtime the person chose, as a local time. Plans count from it. */
  bedtime: Schema.NullOr(ClockTime),
  plans: Schema.Array(TimingPlan),
  /** The latest announced or expired occurrence per plan. */
  done: Schema.Array(Done),
  /** Whether a browser notification is also wanted while Somna is open. */
  notify: Schema.Boolean,
  suggestionsPaused: Schema.optionalKey(Schema.Boolean),
  remindersPaused: Schema.optionalKey(Schema.Boolean),
  /** A future skip can be undone without losing an earlier receipt. */
  skipped: Schema.optionalKey(Schema.Array(Done)),
  /** Reminders that passed unshown, latest per plan, until the person dismisses them. */
  missed: Schema.optionalKey(Schema.Array(Missed)),
  /** Last foreground attempt on this installation, independent of permission. */
  delivery: Schema.optionalKey(Schema.Literals(["unavailable", "shown"]))
})
export type TimingState = typeof TimingState.Type

export const emptyTiming = (): TimingState => ({ bedtime: null, plans: [], done: [], notify: false })

const labels: Record<Technique, string> = {
  signs: "Dream signs",
  reality: "Reality check",
  targets: "Prospective memory",
  mild: "MILD",
  wbtb: "Wake back to bed",
  wild: "WILD",
  stabilize: "Stabilization"
}

export const techniqueLabel = (technique: Technique): string => labels[technique]

// ---------------------------------------------------------------- storage

const namespace = "somna.timing.v1"

/** One key per account on this installation. Nothing of another account is reachable through it. */
export const timingKey = (ownerId: string): string => `${namespace}:${ownerId}`

/** Forgets the account's plans on this installation. Called when the account is cleared. */
export const clearTiming = (ownerId: string): void => {
  try {
    localStorage.removeItem(timingKey(ownerId))
  } catch {
    // Storage refused: there was nothing to clear.
  }
}

export const readTiming = (ownerId: string): TimingState => {
  try {
    const raw = localStorage.getItem(timingKey(ownerId))
    return raw === null ? emptyTiming() : Schema.decodeUnknownSync(TimingState)(JSON.parse(raw))
  } catch {
    return emptyTiming()
  }
}

/** False when the browser refused to keep it; the plans then last for this page only. */
export const writeTiming = (ownerId: string, state: TimingState): boolean => {
  try {
    localStorage.setItem(timingKey(ownerId), JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

// ------------------------------------------------------------- scheduling


/** A reminder that was missed by more than this is not shown: it would be stale. */
export { DUE_WINDOW_MS }

export interface Occurrence {
  /** Epoch milliseconds of the first time the clock shows this moment. */
  readonly at: number
  readonly face: ClockFace
  readonly clockChange?: boolean
}

const offsetAt = (at: number): number => new Date(at).getTimezoneOffset()
const parts = (time: ClockTime): readonly [number, number] => [Number(time.slice(0, 2)), Number(time.slice(3, 5))]

/**
 * A clock time on one local day. A time the clock skips (clocks go forward)
 * is read as the time just after it; a time the clock shows twice (clocks go
 * back) is taken at its first appearance.
 */
const wallClock = (day: number, time: ClockTime): Occurrence => {
  const [hours, minutes] = parts(time)
  const date = new Date(day)
  const at = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hours, minutes, 0, 0).getTime()
  if (new Date(at).getHours() !== hours || new Date(at).getMinutes() !== minutes) return { at, face: "gap" }
  // Check again after the actual offset change, including half-hour transitions.
  const again = at + (offsetAt(at + 86_400_000) - offsetAt(at)) * 60_000
  const later = new Date(again)
  const twice = again !== at && later.getHours() === hours && later.getMinutes() === minutes
  return { at, face: twice ? "twice" : "normal" }
}

/** Preserve the requested time before Date normalizes a skipped hour. */
export function localOccurrence(value: string): Occurrence | null {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return wallClock(date.getTime(), value.slice(11, 16))
}

export const isSuggestion = (plan: TimingPlan) => !plan.timer && (plan.technique === "wbtb" || plan.kind === "bedtime")

export const pausedOnDevice = (plan: TimingPlan, state: TimingState) =>
  !plan.timer && (isSuggestion(plan) ? state.suggestionsPaused : state.remindersPaused) === true

export const skipFor = (plan: TimingPlan, state: TimingState, now: number) =>
  state.skipped?.find(entry => entry.id === plan.id && entry.at > now)

/**
 * When a plan next comes due after `after`, or null when it never does. A
 * bedtime plan needs a bedtime; a once plan that has passed is spent.
 */
export const nextOccurrence = (plan: TimingPlan, bedtime: ClockTime | null, after: number): Occurrence | null => {
  if (plan.kind === "once") return plan.at === undefined || plan.at <= after ? null : { at: plan.at, face: plan.face ?? "normal" }
  const base = plan.kind === "clock" ? plan.time ?? null : bedtime
  if (base === null) return null
  const minutes = plan.kind === "bedtime" ? (plan.offset ?? 0) : 0
  // A positive offset may put yesterday's bedtime on this calendar day. A week
  // is searched, so a weekends-only reminder still finds its next night.
  for (let day = -1; day < 8; day++) {
    const date = new Date(after)
    date.setDate(date.getDate() + day)
    const wall = wallClock(date.getTime(), base)
    if (!onDay(plan, wall.at)) continue
    const at = wall.at + minutes * 60_000
    if (at > after) return { at, face: wall.face, clockChange: offsetAt(at) !== offsetAt(wall.at) }
  }
  return null
}

/** Whether the evening of a moment is one of the plan's days. */
const onDay = (plan: TimingPlan, at: number): boolean => {
  const weekend = new Date(at).getDay() % 6 === 0
  if (plan.days === "weekdays") return !weekend
  if (plan.days === "weekends") return weekend
  return true
}

export interface Due {
  readonly plan: TimingPlan
  readonly at: number
  readonly face: ClockFace
}

/**
 * Plans whose moment has arrived and is still recent, earliest first. One
 * missed by more than the window is passed over: it would be a stale cue.
 */
export const duePlans = (state: TimingState, now: number): ReadonlyArray<Due> => {
  const due: Array<Due> = []
  for (const plan of state.plans) {
    if (plan.timer || plan.paused || pausedOnDevice(plan, state) || isSuggestion(plan)) continue
    const next = upcoming(plan, state, now - DUE_WINDOW_MS)
    if (next === null || next.at > now) continue
    due.push({ plan, at: next.at, face: next.face })
  }
  return due.sort((a, b) => a.at - b.at)
}

/** Record one delivered or expired occurrence. A one-time plan is now spent. */
export const afterCue = (state: TimingState, planId: string, at: number): TimingState => {
  const plan = state.plans.find((other) => other.id === planId)
  const done = [...state.done.filter((entry) => entry.id !== planId), { id: planId, at }]
  if (plan?.kind !== "once") return { ...state, done }
  return applyChange(state, { kind: "remove", id: planId }, at)
}

/**
 * The latest occurrence of each plan that passed unshown, more than the
 * window ago: a delayed reminder. It is reported, never delivered as a cue
 * and never credited. Moments while this installation was paused do not count.
 */
export const missedPlans = (state: TimingState, now: number): ReadonlyArray<Missed> => {
  const missed: Array<Missed> = []
  if (state.remindersPaused) return missed
  for (const plan of state.plans) {
    if (plan.paused || plan.timer || isSuggestion(plan)) continue
    // A recurring plan repeats within a week. Avoid replaying an entire
    // absence when the journal has been closed for months.
    let after = plan.kind === "once" ? plan.createdAt : now - 8 * 86_400_000
    let latest: number | null = null
    while (true) {
      const next = upcoming(plan, state, after)
      if (!next || next.at > now - DUE_WINDOW_MS) break
      latest = next.at
      after = next.at
    }
    if (latest !== null) missed.push({
      id: plan.id, at: latest, technique: plan.technique, recurring: plan.kind !== "once",
      ...(plan.inAppOnly ? { inAppOnly: true } : {})
    })
  }
  return missed
}

/** Records the delayed reminders and drops the single moments that are spent. `added` says how many were found. */
export const withMissed = (state: TimingState, now: number): { readonly state: TimingState; readonly added: number } => {
  const missed = missedPlans(state, now)
  if (missed.length === 0) return { state, added: 0 }
  let next = state
  for (const entry of missed) next = afterCue(next, entry.id, entry.at)
  const kept = (next.missed ?? []).filter(entry => !missed.some(m => m.id === entry.id))
  return { state: { ...next, missed: [...kept, ...missed] }, added: missed.length }
}

/** A zone name for display, or null when the browser does not name its zone. */
export const zoneName = (): string | null => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

// ----------------------------------------------------------------- changes

/** What one action on the page changes about the plans. */
export const TimingChange = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("add"), plan: TimingPlan }),
  Schema.Struct({ kind: Schema.Literal("pause"), id: Schema.String, paused: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("skip"), id: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("remove"), id: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("bedtime"), time: Schema.NullOr(ClockTime) }),
  Schema.Struct({ kind: Schema.Literal("notify"), value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("pauseAll"), suggestions: Schema.Boolean, paused: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("inAppOnly"), id: Schema.String, value: Schema.Boolean }),
  Schema.Struct({ kind: Schema.Literal("undoSkip"), id: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("days"), id: Schema.String, days: PlanDays }),
  Schema.Struct({ kind: Schema.Literal("dismissMissed") })
])
export type TimingChange = typeof TimingChange.Type

export const timerRemaining = (plan: TimingPlan, now: number) => plan.paused ? plan.remaining ?? 0 :
  Math.max(0, (plan.at ?? now) - Math.max(now, plan.createdAt))

// Run synchronously before a backgrounded page can freeze. A second
// visibility or teardown event must never debit an already paused timer.
export const interruptTimers = (ownerId: string) => {
  const state = readTiming(ownerId)
  const now = Date.now()
  const active = state.plans.filter(plan => plan.timer && !plan.paused)
  if (active.length === 0) return
  const paused = active.reduce((s, plan) =>
    applyChange(s, { kind: "pause", id: plan.id, paused: true }, now), state)
  writeTiming(ownerId, paused)
}

/** Applies one change. Skipping marks the next occurrence as spent, so the one after it is next. */
export const applyChange = (state: TimingState, change: TimingChange, now: number): TimingState => {
  switch (change.kind) {
    case "add":
      if (change.plan.timer && state.plans.some(p => p.timer)) return state
      return { ...state, plans: [...state.plans, change.plan] }
    case "pause":
      return { ...state, plans: state.plans.map((plan) => {
        if (plan.id !== change.id || plan.paused === change.paused) return plan
        if (!plan.timer) return { ...plan, paused: change.paused, createdAt: now }
        return change.paused ? { ...plan, paused: true, remaining: timerRemaining(plan, now) }
          : { ...plan, paused: false, createdAt: now, at: now + (plan.remaining ?? 0) }
      }) }
    case "skip": {
      const plan = state.plans.find(p => p.id === change.id)
      if (!plan || plan.timer || plan.paused || pausedOnDevice(plan, state) || skipFor(plan, state, now)) return state
      const next = upcoming(plan, state, now)
      const skipped = (state.skipped ?? []).filter(entry => entry.id !== change.id)
      return !next ? state : { ...state, skipped: [...skipped, { id: change.id, at: next.at }] }
    }
    case "remove": {
      const keep = (entry: { id: string }) => entry.id !== change.id
      return { ...state, plans: state.plans.filter(keep), done: state.done.filter(keep),
        skipped: (state.skipped ?? []).filter(keep), missed: (state.missed ?? []).filter(keep) }
    }
    case "undoSkip":
      return { ...state, skipped: (state.skipped ?? []).filter(entry => entry.id !== change.id || entry.at <= now) }
    case "pauseAll":
      return {
        ...state, [change.suggestions ? "suggestionsPaused" : "remindersPaused"]: change.paused,
        plans: state.plans.map(plan => plan.timer || isSuggestion(plan) !== change.suggestions ? plan : { ...plan, createdAt: now }),
        ...(!change.suggestions && change.paused ? { missed: [] } : {})
      }
    case "days":
      if (state.plans.some(plan => plan.id === change.id && (plan.days ?? "every") === change.days)) return state
      return { ...state, skipped: (state.skipped ?? []).filter(entry => entry.id !== change.id),
        plans: state.plans.map(plan => plan.id === change.id ? { ...plan, days: change.days, createdAt: now } : plan) }
    case "inAppOnly":
      // Timers and Clock suggestions are never delivered in the background, so they keep no such choice.
      return { ...state, plans: state.plans.map(plan =>
        plan.id === change.id && !plan.timer && !isSuggestion(plan) ? { ...plan, inAppOnly: change.value } : plan) }
    case "dismissMissed": {
      const { missed: _missed, ...rest } = state
      return rest
    }
    case "bedtime": {
      const relative = new Set(state.plans.filter(p => p.kind === "bedtime").map(p => p.id))
      return { ...state, bedtime: change.time, skipped: (state.skipped ?? []).filter(entry => !relative.has(entry.id)),
        plans: state.plans.map(plan => relative.has(plan.id) ? { ...plan, createdAt: now } : plan) }
    }
    case "notify": {
      const { delivery: _, ...rest } = state
      return { ...rest, notify: change.value }
    }
  }
}

/** A length of minutes in plain words: `45 min`, `4 h`, `5 h 30 min`. */
export const durationLabel = (minutes: number): string => {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return hours === 0 ? `${rest} min` : rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}

/** A bedtime offset in plain words. */
export const offsetLabel = (minutes: number): string =>
  minutes === 0 ? "at bedtime" : `${durationLabel(Math.abs(minutes))} ${minutes > 0 ? "after" : "before"} bedtime`

const daysLabel = (plan: TimingPlan): string =>
  plan.days === "weekdays" ? "Weekdays" : plan.days === "weekends" ? "Weekends" : "Every day"

/** What the plan says in one line. */
export const scheduleLabel = (plan: TimingPlan): string => {
  switch (plan.kind) {
    case "once":
      return "Once"
    case "clock":
      return `${daysLabel(plan)} at ${plan.time ?? ""}`
    case "bedtime":
      return `${daysLabel(plan)}, ${offsetLabel(plan.offset ?? 0)}`
  }
}

export function upcoming(plan: TimingPlan, state: TimingState, now: number) {
  const last = state.done.find(entry => entry.id === plan.id)?.at ?? 0
  const skipped = state.skipped?.find(entry => entry.id === plan.id)?.at ?? 0
  return nextOccurrence(plan, state.bedtime, Math.max(now, plan.createdAt, last, skipped))
}
