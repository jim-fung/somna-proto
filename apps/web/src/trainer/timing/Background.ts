import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../../packages/ui/src/Moonlight.ts"
import { changeReminders, observeReminders, ReminderStatus } from "./background-runtime.ts"
import { zoneName } from "./plan.ts"
import { zoneLabel } from "./words.ts"

/**
 * Background reminders for this device: an explicit opt-in, separate from
 * the in-app reminders. The runtime owns what is true; this block only shows
 * the latest status and asks for the three changes a person can make.
 */

const Action = Schema.Literals(["enable", "disable", "refresh"])
type Action = typeof Action.Type

type Status = typeof ReminderStatus.Type

const BackgroundModel = Schema.Struct({ status: ReminderStatus })

const BackgroundMessage = UiSchema.TaggedEnum({
  Status: { status: ReminderStatus },
  Clicked: { action: Action }
})

class ChangeBackground extends Command.Service<ChangeBackground>()("somna/trainer/timing/background/Change", {
  args: { ownerId: Schema.String, action: Action }
}) {
  // The runtime reports the outcome as a status; a refused change leaves the controls usable.
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, action }) =>
    Effect.promise(() => changeReminders(ownerId, action))))
}

/** The states that may have changed since they were last looked at. */
const canRetry = new Set<Status["state"]>(["off", "offline", "unconfigured", "home", "denied", "unavailable", "deliveryFailed", "limit", "removing", "signin", "on"])

/** Show the local time zone beside the next delivery window. */
const moment = (at: number): string =>
  `${new Date(at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} · ${zoneLabel(zoneName())}`

const describe = (status: Status): readonly [string, string] => {
  switch (status.state) {
    case "checking":
      return ["Checking background reminders…", "Keep Somna open while this device is checked."]
    case "unsupported":
      return ["Not available in this browser", "This browser cannot receive background reminders. Reminders still appear while Somna is open."]
    case "home":
      return ["Add Somna to the home screen first", "Background reminders need Somna opened from the home screen. In the browser menu choose Add to Home Screen, open Somna from there and come back here."]
    case "offline":
      return ["You are offline", "Changes take effect here right away. Somna updates delivery when you reconnect."]
    case "unconfigured":
      return ["Not available right now", "This server cannot send background reminders to your browser. In-app cues remain available."]
    case "denied":
      return ["Notifications are blocked", "Allow notifications for Somna in the browser or system settings, then check again. Reminders still appear while Somna is open."]
    case "off":
      return ["Background reminders are off", "Turn them on if you want reminders while Somna is closed."]
    case "pending":
      return ["Waiting for your choice", "Answer the notification prompt from the browser to continue."]
    case "on":
      return ["Background reminders are on", ""]
    case "paused":
      return ["Background reminders are paused", "Daytime reminders are paused on this device, so no times are booked."]
    case "unavailable":
      return ["Notifications are not working on this device", "The browser could not set up notifications. Check again."]
    case "deliveryFailed":
      return ["A recent background notification failed", "Reminders are still scheduled. Keep Somna open for in-app cues and check the notification settings on this device."]
    case "signin":
      return ["Sign in to continue", "Sign in to Somna again to keep background reminders working."]
    case "expired":
      return ["The notification subscription expired", "Reconnect to receive background reminders again."]
    case "limit":
      return ["Too many reminder times booked", "Remove some daytime reminder plans, then check again."]
    case "removing":
      return ["Off on this device", "Server removal is pending. Reconnect to finish turning reminders off."]
  }
}

/** Settings block; the runtime reports the first status when it is mounted. */
export const Background = Html.component({
  name: "Background",
  model: BackgroundModel,
  props: Schema.Struct({ ownerId: Schema.String }),
  message: BackgroundMessage,
  restore: false
}).make({
  init: () => ({ status: { state: "checking", wanted: false, next: null, until: null } }),
  update: {
    Status: ($, { status }) => ({ ...$.model, status }),
    Clicked: ($, { action }) => $.run(ChangeBackground.make({ ownerId: $.props.ownerId, action }))
  },
  subscriptions: ({ props }) => [
    Subscription.make("status", props.ownerId, () =>
      Stream.callback<typeof BackgroundMessage.Type>(Effect.fnUntraced(function*(queue) {
        // Interrupted before the runtime is done: the observation is ended.
        yield* Effect.acquireRelease(
          Effect.sync(() => observeReminders(props.ownerId, (status) =>
            Queue.offerUnsafe(queue, BackgroundMessage.Status({ status })))),
          (stop) => Effect.sync(stop)
        )
        yield* Effect.never
      })))
  ],
  view: (h, model) => {
    const status = model.status
    const [title, help] = describe(status)
    const busy = h.isRunning(ChangeBackground)
    return h.section.class("settings-group").attr("aria-label", "Background reminders").children(
      h.h2.class("settings-title").children("Background reminders"),
      h.p.class("settings-help").children(
        "Get a “Time for a pause” when Somna is closed. If you turn this on, Somna receives your browser subscription and upcoming times. Your browser’s push service can see when a message is sent. Notifications contain no dream text or technique names."),
      h.p.class("settings-help").attr("role", "status").children(title),
      help !== "" && h.p.class("settings-help").children(help),
      (status.state === "on" || status.state === "deliveryFailed") && h.div.class("settings-help").children(
        status.next !== null && h.p.class("settings-help").children(`Next reminder · ${moment(status.next)}`),
        status.until !== null && h.p.class("settings-help").children(`Times are booked until ${moment(status.until)}.`),
        h.p.class("settings-help").children(status.next === null ? "No reminders are scheduled in this window." : "Open Somna regularly to refresh the schedule.")
      ),
      (status.state === "off" || status.state === "expired") && h.div.class("timing-actions").children(
        Button(h, {
          variant: "tonal",
          onPress: BackgroundMessage.Clicked({ action: "enable" }),
          disabled: busy
        }).children(status.state === "expired" ? "Reconnect notifications" : "Enable background reminders")
      ),
      (status.wanted || canRetry.has(status.state)) && h.div.class("timing-actions").children(
        status.wanted && Button(h, {
          variant: "quiet",
          onPress: BackgroundMessage.Clicked({ action: "disable" }),
          disabled: busy
        }).children("Turn off background reminders"),
        canRetry.has(status.state) && Button(h, {
          variant: "quiet",
          onPress: BackgroundMessage.Clicked({ action: "refresh" }),
          disabled: busy
        }).children("Check again")
      )
    )
  }
}).pipe(Component.provide(ChangeBackground.layer))
