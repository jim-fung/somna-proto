import { Schema } from "effect"
import { ReminderReply, ReminderSubscription, type ReminderBooking } from "../../../../packages/domain/src/reminders.ts"
import { invalidateReminder } from "./daytime-store.ts"

export const preferenceKey = (owner: string) => "somna.background.v1:" + owner
export const exclusive = <T>(work: () => Promise<T>): Promise<T> =>
  navigator.locks ? navigator.locks.request("somna-daytime", work) : work()

export async function dismissReminders() {
  const registration = await navigator.serviceWorker?.getRegistration()
  if (!registration) return
  const notices = await registration.getNotifications?.({ tag: "somna-daytime" })
  for (const notice of notices ?? []) notice.close()
}

export async function unsubscribeReminders() {
  await invalidateReminder()
  await dismissReminders().catch(() => undefined)
  const registration = await navigator.serviceWorker?.getRegistration()
  const push = await registration?.pushManager?.getSubscription()
  if (push) await push.unsubscribe()
}

// The server separately removes its copy with session revocation. End the
// local grant even when the sign-out request has to wait for connectivity.
export function forgetReminders(owner: string) {
  try {
    localStorage.removeItem(preferenceKey(owner))
  } catch { /* The worker must still forget its active channel. */ }
  void invalidateReminder().catch(() => undefined)
  void exclusive(unsubscribeReminders).catch(() => undefined)
}

export class ReminderFailure extends Error {
  constructor(readonly status: number) { super("Reminder service unavailable") }
}

type Request = { action: "status" } | { action: "disable", revision: number } |
  { action: "replace", revision: number, booking: ReminderBooking }

export async function requestReminders(owner: string, data: Request) {
  const response = await fetch("/api/account/reminders", {
    method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
    headers: { "Content-Type": "application/json", "X-Somna-Owner": owner },
    body: JSON.stringify(data), signal: AbortSignal.timeout(10_000)
  })
  if (!response.ok) throw new ReminderFailure(response.status)
  return Schema.decodeUnknownSync(ReminderReply)(await response.json())
}

// A key refresh can change the encryption material without changing the URL.
// Keep only a fingerprint for detecting change between visits.
export async function describePush(push: PushSubscription) {
  const subscription = Schema.decodeUnknownSync(ReminderSubscription)(push.toJSON())
  const bytes = new TextEncoder().encode(JSON.stringify(subscription))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return { subscription, fingerprint: btoa(String.fromCharCode(...digest)) }
}

export function sameSigningKey(push: PushSubscription, key: string): boolean {
  const bytes = push.options.applicationServerKey
  return !!bytes && btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-")
    .replaceAll("/", "_").replace(/=+$/, "") === key
}
