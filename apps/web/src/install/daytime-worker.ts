import { claimReminder, finishReminder, invalidateReminder, releaseReminder } from "./daytime-store.ts"

/**
 * Service worker for background daytime reminders. A push names one claimed
 * moment; it is shown only when the store still holds the claim, so a moment
 * cancelled or delivered meanwhile stays silent. The notification carries no
 * plan details; the page is told separately. It never asks for permission or
 * subscribes on its own.
 */

const tag = "somna-daytime"

/**
 * The parts of the worker scope this file uses. The DOM tsconfig has no
 * service worker lib, so they are declared here by hand.
 */
interface WorkerWindow {
  readonly url: string
  postMessage(message: unknown): void
  focus(): Promise<unknown>
}

interface WorkerEvent {
  waitUntil(promise: Promise<unknown>): void
}

interface WorkerScope {
  readonly registration: {
    showNotification(title: string, options: NotificationOptions): Promise<void>
    getNotifications(options: { tag: string }): Promise<Notification[]>
  }
  readonly clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<ReadonlyArray<WorkerWindow>>
    openWindow(url: string): Promise<unknown>
  }
  addEventListener(type: string, listener: (event: WorkerEvent) => void): void
}

interface WorkerPushEvent extends WorkerEvent {
  readonly data?: { json(): unknown } | null
}

interface WorkerNotificationEvent extends WorkerEvent {
  readonly notification: Notification
}

const scope = self as unknown as WorkerScope

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The push body when it names a channel and a sound moment, else null. */
const readPush = (event: WorkerPushEvent): { readonly channel: string; readonly at: number } | null => {
  let body: unknown
  try {
    body = event.data?.json()
  } catch {
    return null
  }
  if (typeof body !== "object" || body === null) return null
  const { channel, at } = body as Record<string, unknown>
  if (typeof channel !== "string" || !uuid.test(channel)) return null
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0) return null
  return { channel, at }
}

/** Sends a message to every open Somna window. */
const post = async (message: object): Promise<void> => {
  const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true })
  for (const window of windows) window.postMessage(message)
}

const deliver = async (event: WorkerPushEvent): Promise<void> => {
  const push = readPush(event)
  if (push === null || Notification.permission !== "granted") return
  if (!(await claimReminder(push.channel, push.at, Date.now()))) return
  try {
    await scope.registration.showNotification("Somna", { body: "Time for a pause.", tag, icon: "/icon-192.png" })
  } catch {
    await releaseReminder(push.channel, push.at, true)
    await post({ type: "SOMNA_REMINDER_FAILED" })
    return
  }
  if (await finishReminder(push.channel, push.at, true)) {
    await post({ type: "SOMNA_REMINDER_SHOWN", at: push.at })
  } else {
    // Opt-out or a schedule replacement overtook the browser display call.
    for (const notice of await scope.registration.getNotifications({ tag })) notice.close()
  }
}

const open = async (event: WorkerNotificationEvent): Promise<void> => {
  if (event.notification.tag !== tag && event.notification.tag !== "somna-timing") return
  event.notification.close()
  const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true })
  // Keep the user's current activity intact, including a recording.
  // A standalone help document is not a running copy of the app.
  const window = windows.find(client => {
    const url = new URL(client.url)
    return url.origin === self.location.origin && !url.pathname.endsWith(".html")
  })
  if (window !== undefined) await window.focus()
  else await scope.clients.openWindow("/trainer")
}

const renew = async (): Promise<void> => {
  await invalidateReminder()
  await post({ type: "SOMNA_SUBSCRIPTION_CHANGED" })
}

scope.addEventListener("push", (event) => event.waitUntil(deliver(event as WorkerPushEvent)))
scope.addEventListener("notificationclick", (event) => event.waitUntil(open(event as WorkerNotificationEvent)))
scope.addEventListener("pushsubscriptionchange", (event) => event.waitUntil(renew()))
