import { isSuggestion, pausedOnDevice, upcoming, type TimingState } from "./plan.ts"
import { SCHEDULE_HORIZON_MS, SCHEDULE_LIMIT } from "../../../../../packages/domain/src/reminders.ts"

/**
 * Every moment a daytime reminder comes due between `now` and eight days
 * ahead on the local clock, earliest first, each listed once. Timers, Clock
 * app suggestions and paused plans are left out, as is `state.notify`, which
 * only concerns notifications while Somna is open. Throws RangeError instead
 * of dropping moments when a plan list is too large to book.
 */
export const daytimeSchedule = (state: TimingState, now: number): Array<number> => {
  const horizon = now + SCHEDULE_HORIZON_MS
  const times = new Set<number>()
  for (const plan of state.plans) {
    if (plan.timer || plan.paused || pausedOnDevice(plan, state) || isSuggestion(plan) || plan.inAppOnly === true) continue
    let next = upcoming(plan, state, now)
    while (next !== null && next.at <= horizon) {
      times.add(next.at)
      if (times.size > SCHEDULE_LIMIT) throw new RangeError("Too many daytime reminders")
      next = upcoming(plan, state, next.at)
    }
  }
  return Array.from(times).sort((a, b) => a - b)
}
