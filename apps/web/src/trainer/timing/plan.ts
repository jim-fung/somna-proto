import { Schema } from "effect"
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

export const TimingPlan = Schema.Struct({
  id: Schema.String,
  technique: Technique,
  kind: PlanKind,
  /** once: the moment, epoch milliseconds. */
  at: Schema.optionalKey(Schema.Number),
  timer: Schema.optionalKey(Schema.Boolean),
  remaining: Schema.optionalKey(Schema.Number),
  /** clock: the local time. bedtime: kept on `offset` alone. */
  time: Schema.optionalKey(ClockTime),
  /** bedtime: minutes after the bedtime; negative for before. */
  offset: Schema.optionalKey(Schema.Number),
  paused: Schema.Boolean,
  createdAt: Schema.Number
})
export type TimingPlan = typeof TimingPlan.Type

const Done = Schema.Struct({ id: Schema.String, at: Schema.Number })

export const TimingState = Schema.Struct({
  /** The bedtime the person chose, as a local time. Plans count from it. */
  bedtime: Schema.NullOr(ClockTime),
  plans: Schema.Array(TimingPlan),
  /** Per plan, the occurrence last announced or skipped: it is never announced again. */
  done: Schema.Array(Done),
  /** Whether a browser notification is also wanted while Somna is open. */
  notify: Schema.Boolean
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
export const DUE_WINDOW_MS = 90_000

/** How the zone treats a clock time on a given day. */
export const ClockFace = Schema.Literals(["normal", "gap", "twice"])
export type ClockFace = typeof ClockFace.Type

export interface Occurrence {
  /** Epoch milliseconds of the first time the clock shows this moment. */
  readonly at: number
  readonly face: ClockFace
}

const offsetAt = (at: number): number => new Date(at).getTimezoneOffset()
const dayStart = (at: number): number => new Date(new Date(at).getFullYear(), new Date(at).getMonth(), new Date(at).getDate()).getTime()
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
  // The same wall time an hour of offset later is the second showing of a repeated time.
  const again = at + (offsetAt(at + 3_600_000) - offsetAt(at)) * 60_000
  const later = new Date(again)
  const twice = again !== at && later.getHours() === hours && later.getMinutes() === minutes
  return { at, face: twice ? "twice" : "normal" }
}

/** The face of a moment already chosen: whether its own clock time is skipped or repeated that day. */
const faceOf = (at: number): ClockFace => {
  const date = new Date(at)
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` as ClockTime
  return wallClock(dayStart(at), time).face
}

/**
 * When a plan next comes due after `after`, or null when it never does. A
 * bedtime plan needs a bedtime; a once plan that has passed is spent.
 */
export const nextOccurrence = (plan: TimingPlan, bedtime: ClockTime | null, after: number): Occurrence | null => {
  if (plan.kind === "once") return plan.at === undefined || plan.at <= after ? null : { at: plan.at, face: faceOf(plan.at) }
  const base = plan.kind === "clock" ? plan.time ?? null : bedtime
  if (base === null) return null
  const minutes = plan.kind === "bedtime" ? (plan.offset ?? 0) : 0
  // A positive offset may put yesterday's bedtime on this calendar day.
  for (let day = -1; day < 3; day++) {
    const date = new Date(after)
    date.setDate(date.getDate() + day)
    const wall = wallClock(date.getTime(), base)
    const at = wall.at + minutes * 60_000
    if (at > after) return { at, face: wall.face }
  }
  return null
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
  const done = new Map(state.done.map((entry) => [entry.id, entry.at]))
  const due: Array<Due> = []
  for (const plan of state.plans) {
    if (plan.paused) continue
    const next = nextOccurrence(plan, state.bedtime, Math.max(plan.createdAt, now - DUE_WINDOW_MS))
    if (next === null || next.at > now || done.get(plan.id) === next.at) continue
    due.push({ plan, at: next.at, face: next.face })
  }
  return due.sort((a, b) => a.at - b.at)
}

/** Records an occurrence as announced or skipped, and drops a spent once plan. */
export const afterCue = (state: TimingState, planId: string, at: number): TimingState => {
  const plan = state.plans.find((other) => other.id === planId)
  const done = [...state.done.filter((entry) => entry.id !== planId), { id: planId, at }]
  return plan?.kind === "once" ? { ...state, plans: state.plans.filter((other) => other.id !== planId) } : { ...state, done }
}

export const isDone = (state: TimingState, planId: string, at: number): boolean =>
  state.done.some((entry) => entry.id === planId && entry.at === at)

/** A zone name for display, or null when the browser does not name its zone. */
export const zoneName = (): string | null => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

export const clockFaceNote = (face: ClockFace): string | null => {
  switch (face) {
    case "gap":
      return "The clock skips that time that night (it goes forward), so the reminder comes just after it."
    case "twice":
      return "The clock shows that time twice that night (it goes back); the first is used."
    default:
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
  Schema.Struct({ kind: Schema.Literal("notify"), value: Schema.Boolean })
])
export type TimingChange = typeof TimingChange.Type

/** Applies one change. Skipping marks the next occurrence as spent, so the one after it is next. */
export const applyChange = (state: TimingState, change: TimingChange, now: number): TimingState => {
  switch (change.kind) {
    case "add":
      return { ...state, plans: [...state.plans, change.plan] }
    case "pause":
      return { ...state, plans: state.plans.map((plan) => {
        if (plan.id !== change.id) return plan
        if (!plan.timer) return { ...plan, paused: change.paused, createdAt: now }
        return change.paused ? { ...plan, paused: true, remaining: Math.max(0, (plan.at ?? now) - now) }
          : { ...plan, paused: false, createdAt: now, at: now + (plan.remaining ?? 0) }
      }) }
    case "skip": {
      const plan = state.plans.find((other) => other.id === change.id)
      const next = plan === undefined ? null : upcoming(plan, state, now)
      return next === null ? state : afterCue(state, change.id, next.at)
    }
    case "remove":
      return { ...state, plans: state.plans.filter((plan) => plan.id !== change.id), done: state.done.filter((entry) => entry.id !== change.id) }
    case "bedtime":
      return { ...state, bedtime: change.time, plans: state.plans.map(p => p.kind === "bedtime" ? { ...p, createdAt: now } : p) }
    case "notify":
      return { ...state, notify: change.value }
  }
}

/** A bedtime offset in plain words. */
export const offsetLabel = (minutes: number): string =>
  minutes === 0 ? "at bedtime" : minutes > 0 ? `${minutes} min after bedtime` : `${-minutes} min before bedtime`

/** What the plan says in one line. */
export const scheduleLabel = (plan: TimingPlan): string => {
  switch (plan.kind) {
    case "once":
      return "Once"
    case "clock":
      return `Every day at ${plan.time ?? ""}`
    case "bedtime":
      return `Every day, ${offsetLabel(plan.offset ?? 0)}`
  }
}

export function upcoming(plan: TimingPlan, state: TimingState, now: number) {
  const skipped = state.done.find(entry => entry.id === plan.id)?.at ?? 0
  return nextOccurrence(plan, state.bedtime, Math.max(now, skipped))
}
