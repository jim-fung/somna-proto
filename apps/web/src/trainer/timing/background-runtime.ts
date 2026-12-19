import { Schema } from "effect"
import { bindingKey, lockKey, parseBinding } from "../../account/Binding.ts"
import { isHomeScreen } from "../../install/OfflineStatus.ts"
import {
  activateReminder, claimReminder, finishReminder, invalidateReminder, releaseReminder, reminderWindow, type LocalWindow
} from "../../install/daytime-store.ts"
import {
  describePush, dismissReminders, exclusive, preferenceKey, ReminderFailure, requestReminders,
  sameSigningKey, unsubscribeReminders
} from "../../install/daytime-client.ts"
import { daytimeSchedule } from "./schedule.ts"
import { afterCue, duePlans, readTiming, timingKey, writeTiming, type Due } from "./plan.ts"
import { accountForShown } from "./receipts.ts"

export const ReminderStatus = Schema.Struct({
  state: Schema.Literals(["checking", "unsupported", "home", "offline", "unconfigured", "denied", "off",
    "pending", "on", "paused", "unavailable", "deliveryFailed", "signin", "expired", "limit", "removing"]),
  wanted: Schema.Boolean,
  next: Schema.NullOr(Schema.Number),
  until: Schema.NullOr(Schema.Number)
})
type Status = typeof ReminderStatus.Type
type Listener = (value: Status) => void
const observers = new Map<string, Set<Listener>>()
const prepared = new Map<string, { registration: ServiceWorkerRegistration, key: string }>()
const removing = "removing"
const pending = "pending"
const intent = (owner: string) => localStorage.getItem(preferenceKey(owner))
const bound = (owner: string) => !localStorage.getItem(lockKey) && parseBinding(localStorage.getItem(bindingKey)) === owner

export function wantsReminders(owner: string) {
  try {
    const value = intent(owner)
    return !!value && value !== removing && bound(owner)
  } catch { return false }
}

const report = (owner: string, state: Status["state"], window?: LocalWindow) => {
  const status: Status = {
    state, wanted: wantsReminders(owner), next: window?.times.find(at => at > Date.now()) ?? null,
    until: window?.until ?? null
  }
  for (const listener of observers.get(owner) ?? []) listener(status)
}

export function observeReminders(owner: string, listener: Listener) {
  const listeners = observers.get(owner) ?? new Set<Listener>()
  observers.set(owner, listeners)
  listeners.add(listener)
  void changeReminders(owner, "refresh")
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      observers.delete(owner)
      prepared.delete(owner)
    }
  }
}

export function readDelivered(owner: string, shown: readonly number[]) {
  const current = readTiming(owner)
  const next = accountForShown(current, shown)
  if (next !== current && wantsReminders(owner)) writeTiming(owner, next)
}

/** The visible app and the worker compete for the same occurrence. Only the
 * winner may display it. Outside the booking window local cues still work. */
export async function takeCue(owner: string, due: Due): Promise<boolean> {
  const { at, plan } = due
  const consume = () => {
    if (document.hidden) return false
    const state = readTiming(owner)
    const current = duePlans(state, Date.now()).find(item => item.plan.id === plan.id && item.at === at)
    return !!current && writeTiming(owner, afterCue(state, plan.id, at))
  }
  if (plan.inAppOnly || !wantsReminders(owner)) return consume()

  const local = await reminderWindow().catch(() => undefined)
  if (!bound(owner)) return false
  if (!local || local.channel !== intent(owner) || local.until <= Date.now() || !local.times.includes(at)) {
    return consume()
  }
  const claimed = await claimReminder(local.channel, at, Date.now()).catch(() => null)
  if (claimed === null) return bound(owner) && consume()
  if (!claimed) {
    // A worker still displaying the notice can finish (or release) before the next tick.
    if (local.shown.includes(at)) readDelivered(owner, [at])
    return false
  }
  if (!bound(owner) || intent(owner) !== local.channel || !consume()) {
    await releaseReminder(local.channel, at).catch(() => undefined)
    return false
  }
  await finishReminder(local.channel, at).catch(() => false)
  readDelivered(owner, [at])
  planChanged(owner)
  return bound(owner) && !document.hidden
}

const sameTimes = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((t, i) => t === b[i])

async function reconcile(owner: string, requested?: PushSubscription) {
  if (!bound(owner)) return
  const key = preferenceKey(owner)
  const expected = intent(owner)
  const stillCurrent = () => bound(owner) && expected === intent(owner)
  if (expected === removing) {
    await invalidateReminder()
    await dismissReminders().catch(() => undefined)
    if (!navigator.onLine || !stillCurrent()) return report(owner, "removing")
    await unsubscribeReminders().catch(() => undefined)
    if (!stillCurrent()) return
    const old = await requestReminders(owner, { action: "status" })
    if (!stillCurrent()) return
    // Also advance the revision if a previous registration is still in flight.
    await requestReminders(owner, { action: "disable", revision: old.revision })
    if (!stillCurrent()) return
    localStorage.removeItem(key)
    return reconcile(owner)
  }

  const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  if (appleMobile && !isHomeScreen()) return report(owner, "home")
  if (!window.isSecureContext || !("Notification" in window) || !("PushManager" in window) ||
      !("serviceWorker" in navigator) || !("indexedDB" in window)) return report(owner, "unsupported")

  let local = expected ? await reminderWindow() : undefined
  if (!stillCurrent()) return
  if (local?.channel !== expected) local = undefined
  if (local?.shown.length) readDelivered(owner, local.shown)
  const state = readTiming(owner)
  const now = Date.now()
  const wanted = expected !== null
  let times: number[] = []
  let overflow = false
  if (wanted) {
    try { times = daytimeSchedule(state, now) }
    catch (error) {
      if (!(error instanceof RangeError)) throw error
      overflow = true
    }
  }

  // Removing, pausing, skipping or changing a time while disconnected
  // immediately narrows the worker's allow-list. Only a server reply can add.
  if (local && (state.remindersPaused || overflow || Notification.permission !== "granted" || local.until <= now)) {
    await invalidateReminder()
    await dismissReminders().catch(() => undefined)
    local = undefined
  } else if (local) {
    const kept = local.times.filter(t => t <= now || times.includes(t))
    if (kept.length !== local.times.length) {
      await activateReminder({ ...local, fingerprint: "", times: kept })
      await dismissReminders().catch(() => undefined)
      local = { ...local, fingerprint: "", times: kept }
    }
  }
  if (!navigator.onLine) return report(owner, "offline")
  if (!stillCurrent()) return
  const remote = await requestReminders(owner, { action: "status" })
  if (!stillCurrent()) return
  const cancel = async () => {
    if (remote.channel && stillCurrent()) await requestReminders(owner, { action: "disable", revision: remote.revision })
  }
  if (Notification.permission === "denied") {
    await cancel()
    if (wanted && stillCurrent()) await unsubscribeReminders().catch(() => undefined)
    return report(owner, "denied")
  }
  const unavailableRoute = async () => {
    prepared.delete(owner)
    if (wanted && stillCurrent()) {
      // A refused replacement leaves the previous booking intact on the
      // server. Retire both the old schedule and the browser subscription.
      await invalidateReminder()
      await cancel()
      if (stillCurrent()) await unsubscribeReminders().catch(() => undefined)
      if (stillCurrent()) localStorage.removeItem(key)
    } else await cancel()
    return report(owner, "unconfigured")
  }
  if (!remote.publicKey) return unavailableRoute()
  const registration = await navigator.serviceWorker.getRegistration()
  if (!registration?.active || !registration.pushManager) return report(owner, "unavailable")
  if (observers.has(owner)) prepared.set(owner, { registration, key: remote.publicKey })
  if (!wanted) {
    await cancel()
    return report(owner, "off")
  }
  if (state.remindersPaused || overflow) {
    await cancel()
    return report(owner, overflow ? "limit" : "paused")
  }
  const push = requested ?? await registration.pushManager.getSubscription()
  if (!stillCurrent()) return
  if (!push || Notification.permission !== "granted" || !sameSigningKey(push, remote.publicKey) ||
      (push.expirationTime !== null && push.expirationTime <= now)) {
    await invalidateReminder()
    await cancel()
    if (push) await push.unsubscribe().catch(() => false)
    return report(owner, "expired")
  }
  const { subscription, fingerprint } = await describePush(push)
  if (!stillCurrent()) return
  // A still-current local subscription that the service forgot (e.g. 410)
  // needs a new, explicit browser enrollment, not a replay of the dead URL.
  if (!requested && !remote.channel && local && local.fingerprint === fingerprint && local.until > now) {
    await unsubscribeReminders()
    return report(owner, "expired")
  }
  if (!requested && local && local.channel === remote.channel && local.fingerprint === fingerprint &&
      local.renewAfter > now &&
      sameTimes(local.times.filter(t => t > now), times.filter(t => t < local.until))) {
    return report(owner, remote.failed || local.displayFailed ? "deliveryFailed" : "on", local)
  }

  const channel = crypto.randomUUID()
  const saved = await requestReminders(owner, {
    action: "replace", revision: remote.revision, booking: { channel, times, subscription }
  }).catch(error => {
    if (error instanceof ReminderFailure && error.status === 422) return null
    throw error
  })
  if (!saved) return unavailableRoute()
  if (!stillCurrent() || saved.channel !== channel || !saved.until) return
  // A second change can occur while the registration request is in flight.
  // Never authorize an older revision after a pause or a change of account.
  const current = readTiming(owner)
  if (current.remindersPaused || !sameTimes(times, daytimeSchedule(current, now))) return
  const until = Math.min(saved.until, push.expirationTime ?? saved.until)
  // A short remaining session may cap every new booking at the same time.
  // Avoid replacing it on every visit or bouncing changes between tabs.
  const renewAfter = Math.max(now + 3_600_000, until - 86_400_000)
  const booking = { channel, until, renewAfter, times: times.filter(t => t < until), fingerprint }
  localStorage.setItem(key, channel)
  await activateReminder(booking)
  if (!bound(owner) || intent(owner) !== channel) return invalidateReminder()
  report(owner, "on", booking)
}

export async function changeReminders(owner: string, action: "enable" | "disable" | "refresh"): Promise<void> {
  try {
    if (!bound(owner)) return
    if (action === "disable") {
      localStorage.setItem(preferenceKey(owner), removing)
      report(owner, "removing")
      await invalidateReminder()
    }
    let push: PushSubscription | undefined
    if (action === "enable") {
      const ready = prepared.get(owner)
      if (!ready || !navigator.onLine) return report(owner, navigator.onLine ? "unavailable" : "offline")
      report(owner, "pending")
      // Start directly from the opt-in gesture. Resume and refresh never
      // request permission, even when the previous subscription disappeared.
      push = await ready.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: ready.key })
      if (!bound(owner) || intent(owner) === removing) {
        await push.unsubscribe()
        return
      }
      localStorage.setItem(preferenceKey(owner), pending)
    }
    await exclusive(() => reconcile(owner, push))
  } catch (error) {
    if (!bound(owner)) return
    if (error instanceof ReminderFailure && [401, 403].includes(error.status)) {
      await invalidateReminder().catch(() => undefined)
      return report(owner, "signin")
    }
    if (action === "enable" && error instanceof DOMException && error.name === "NotAllowedError" &&
        Notification.permission === "default") return report(owner, wantsReminders(owner) ? "expired" : "off")
    if (typeof Notification !== "undefined" && Notification.permission === "denied") return report(owner, "denied")
    report(owner, navigator.onLine ? "unavailable" : "offline")
  }
}

export function planChanged(owner: string) {
  if (wantsReminders(owner)) void changeReminders(owner, "refresh")
}

/** Follows the unlocked account wherever the user is in the app. A refresh
 * can reuse a current subscription, but never asks for permission. */
export function startReminders(owner: string) {
  const events = new AbortController()
  const { signal } = events
  const refresh = () => {
    try {
      if (!signal.aborted && (intent(owner) || observers.has(owner))) void changeReminders(owner, "refresh")
    } catch { /* No persistent grant if the browser blocks storage. */ }
  }
  const visible = () => { if (!document.hidden) refresh() }
  window.addEventListener("online", refresh, { signal })
  window.addEventListener("offline", refresh, { signal })
  window.addEventListener("pageshow", visible, { signal })
  document.addEventListener("visibilitychange", visible, { signal })
  window.addEventListener("storage", event => {
    if (event.key === preferenceKey(owner) || event.key === timingKey(owner)) refresh()
  }, { signal })
  navigator.serviceWorker?.addEventListener("message", event => {
    if (event.source !== navigator.serviceWorker.controller) return
    if (["SOMNA_SUBSCRIPTION_CHANGED", "SOMNA_REMINDER_SHOWN", "SOMNA_REMINDER_FAILED"].includes(event.data?.type)) refresh()
  }, { signal })
  void navigator.permissions?.query({ name: "notifications" }).then(permission => {
    permission.addEventListener("change", refresh, { signal })
  }).catch(() => undefined)
  // Refresh the rolling schedule and recheck time zone changes during long visits.
  const timer = setInterval(visible, 15 * 60_000)
  visible()
  return () => {
    events.abort()
    clearInterval(timer)
  }
}
