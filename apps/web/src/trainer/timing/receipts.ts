import { afterCue, duePlans, isSuggestion, pausedOnDevice, type TimingPlan, type TimingState } from "./plan.ts"

/**
 * Credits the instants at which a background notification was already shown,
 * so the same moment is not announced again in the app nor listed as missed.
 * An instant is credited to every reminder that was due then and is allowed
 * in the background; nothing else in the state is touched, and no practice is
 * ever created. The same object comes back when there is nothing to change.
 */
export const accountForShown = (state: TimingState, shown: readonly number[]): TimingState => {
  let next = state
  const instants = [...shown].sort((a, b) => a - b)
  for (const at of instants) {
    const due = duePlans(next, at).filter(entry => entry.at === at && entry.plan.inAppOnly !== true)
    for (const { plan } of due) {
      // A moment already announced or expired in the app needs no second receipt.
      if (next.done.some(entry => entry.id === plan.id && entry.at === at)) continue
      next = afterCue(next, plan.id, at)
    }
  }
  // A missed entry for a shown instant was never missed, even when its receipt
  // was already written as expired. A one-time plan may already have been
  // removed as spent.
  const delivered = new Set(instants)
  const missed = next.missed?.filter(entry => {
    if (entry.inAppOnly || !delivered.has(entry.at)) return true
    const plan = next.plans.find(other => other.id === entry.id)
    return plan !== undefined && !background(plan, next)
  })
  if (missed !== undefined && missed.length !== next.missed?.length) next = { ...next, missed }
  return next
}

/** The reminders duePlans may deliver, narrowed to those that also go to the background. */
const background = (plan: TimingPlan, state: TimingState): boolean =>
  !plan.timer && !plan.paused && !pausedOnDevice(plan, state) && !isSuggestion(plan) && plan.inAppOnly !== true
