import { Effect, Option, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { JournalError, journal } from "../../../../packages/database/browser/index.ts"
import { Button } from "../../../../packages/ui/src/Moonlight.ts"

/**
 * Offline access on this device, as far as this page can honestly tell (UX
 * S012 checking, S013 readiness, S014 partial installation): whether it was
 * opened from the home screen, whether the service worker controlling the page
 * holds every app file offline, and whether the journal on this device opens.
 * The check includes the current owner's local key. Reopening offline and
 * the state of synchronisation are separate observations.
 */

const Mode = Schema.Literals(["pending", "homeScreen", "browser"])
const FilesState = Schema.Literals(["pending", "confirmed", "missing", "unconfirmed"])
const StorageState = Schema.Literals(["pending", "ready", "busy", "failed"])

/** `missing` counts app files the offline copy does not hold; only for "missing". */
const FilesCheck = Schema.Struct({ state: FilesState, missing: Schema.Number, waiting: Schema.optionalKey(Schema.Boolean) })

const OfflineStatusModel = Schema.Struct({
  mode: Mode,
  files: FilesCheck,
  storage: StorageState
})
type OfflineStatusModel = typeof OfflineStatusModel.Type

const OfflineStatusMessage = UiSchema.TaggedEnum({
  RequestedCheck: {},
  CheckedOffline: { mode: Mode, files: FilesCheck, storage: StorageState },
  ClickedRefresh: {}
})

/** What scripts/offline.ts answers to { type: "SOMNA_STATUS" } from the controlling worker. */
const StatusReply = Schema.Struct({
  type: Schema.Literal("SOMNA_STATUS"),
  revision: Schema.String,
  waiting: Schema.optionalKey(Schema.Boolean),
  recovery: Schema.optionalKey(Schema.Boolean),
  missing: Schema.Array(Schema.String)
})

/** A worker that cannot answer in this time confirms nothing. */
const STATUS_TIMEOUT_MS = 5000

export const isHomeScreen = (): boolean =>
  typeof window !== "undefined" && (window.matchMedia("(display-mode: standalone)").matches ||
  (navigator as Navigator & { readonly standalone?: boolean | undefined }).standalone === true)

const askServiceWorker = Effect.fn("OfflineStatus.askServiceWorker")(function* (repair: boolean): Effect.fn.Return<
  typeof FilesCheck.Type
> {
  if (!("serviceWorker" in navigator)) return { state: "unconfirmed", missing: 0 }
  const container = navigator.serviceWorker
  // Only the worker serving this page can vouch for the copies it holds.
  const controller = container.controller
  if (controller === null) return { state: "unconfirmed", missing: 0 }

  return yield* Effect.callback<typeof FilesCheck.Type>((resume) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onMessage = (event: MessageEvent<unknown>) => {
      // A reply from any other worker or window is not about this page.
      if (event.source !== controller || container.controller !== controller) return
      const reply = Schema.decodeUnknownOption(StatusReply)(event.data)
      if (Option.isNone(reply)) return
      if (reply.value.recovery) return settle({ state: "unconfirmed", missing: 0 })
      const missing = reply.value.missing.length
      settle({ state: missing === 0 ? "confirmed" : "missing", missing, waiting: reply.value.waiting === true })
    }
    const settle = (outcome: typeof FilesCheck.Type) => {
      if (timer !== undefined) clearTimeout(timer)
      container.removeEventListener("message", onMessage)
      resume(Effect.succeed(outcome))
    }
    timer = setTimeout(() => settle({ state: "unconfirmed", missing: 0 }), STATUS_TIMEOUT_MS)
    container.addEventListener("message", onMessage)
    try {
      controller.postMessage({ type: "SOMNA_STATUS", repair: repair && navigator.onLine })
    } catch {
      settle({ state: "unconfirmed", missing: 0 })
    }
    // Interrupted before an answer: no listener or timer is left behind.
    return Effect.sync(() => {
      if (timer !== undefined) clearTimeout(timer)
      container.removeEventListener("message", onMessage)
    })
  })
})

/** Opens the shared journal if needed and leaves it open; the worker is never closed here. */
const probeStorage = Effect.fn("OfflineStatus.probeStorage")(function* (ownerId: string): Effect.fn.Return<
  typeof StorageState.Type
> {
  // "busy" means another tab or window holds the journal; every other failure is "failed".
  return yield* Effect.tryPromise({ try: () => journal.probe(ownerId), catch: (cause) => cause }).pipe(
    Effect.match({
      onSuccess: (): typeof StorageState.Type => "ready",
      onFailure: (cause): typeof StorageState.Type =>
        cause instanceof JournalError && cause.code === "busy" ? "busy" : "failed"
    })
  )
})

class CheckOffline extends Command.Service<CheckOffline>()("somna/install/CheckOffline", {
  args: { ownerId: Schema.String, repair: Schema.Boolean },
  success: OfflineStatusMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    return ({ ownerId, repair }) =>
      Effect.all([askServiceWorker(repair), probeStorage(ownerId)], { concurrency: 2 }).pipe(
        Effect.map(([files, storage]) => OfflineStatusMessage.CheckedOffline({
          mode: isHomeScreen() ? "homeScreen" : "browser", files, storage
        }))
      )
  }))
}

const describeFiles = (model: OfflineStatusModel): string => {
  switch (model.files.state) {
    case "pending":
      return "Checking app files…"
    case "confirmed":
      return "App files are saved for offline use."
    case "missing":
      return model.files.missing === 1
        ? "One app file is missing. Repair it while online."
        : `${model.files.missing} app files are missing. Repair them while online.`
    case "unconfirmed":
      return "The offline copies could not be confirmed. Check again while online."
  }
}

const describeStorage = (storage: typeof StorageState.Type): string => {
  switch (storage) {
    case "pending":
      return "Checking journal storage…"
    case "ready":
      return "Journal storage can save and read back changes."
    case "busy":
      return "Another tab is using the journal. Close it and check again."
    case "failed":
      return "The journal on this device did not answer. Nothing has been cleared."
  }
}

const describeReadiness = (model: OfflineStatusModel): string => {
  if (model.files.state === "pending" || model.storage === "pending") return "Keep Somna open while we check."
  if (model.mode === "browser") {
    return "These checks apply to this tab. Open Somna from the home screen and repeat them before relying on offline access."
  }
  if (model.files.state === "confirmed" && model.storage === "ready") {
    return "The installed app passed both checks. Close Somna and reopen it in airplane mode before your first night."
  }
  return "Offline access is not confirmed on this device yet."
}

const pending = (): OfflineStatusModel => ({
  mode: "pending",
  files: { state: "pending", missing: 0 },
  storage: "pending"
})

/** Settings block with one refresh; the first check starts when it is mounted. */
export const OfflineStatus = Html.component({
  name: "OfflineStatus",
  model: OfflineStatusModel,
  props: Schema.Struct({ ownerId: Schema.String }),
  message: OfflineStatusMessage,
  restore: false
}).make({
  init: pending,
  update: {
    RequestedCheck: ($) => $.run(CheckOffline.make({ ownerId: $.props.ownerId, repair: false })),
    CheckedOffline: ($, { mode, files, storage }) => $.evolve({ mode, files, storage }),
    ClickedRefresh: ($) =>
      $.evolve({ files: { state: "pending", missing: 0 }, storage: "pending" }).run(CheckOffline.make({ ownerId: $.props.ownerId, repair: true }))
  },
  subscriptions: () => [Subscription.make("check", Stream.make(OfflineStatusMessage.RequestedCheck()))],
  view: (h, model) =>
    h.section.class("settings-group").attr("aria-live", "polite").children(
      h.h2.class("settings-title").children("Offline access"),
      model.mode !== "pending" && h.p.class("settings-help").children(
        model.mode === "homeScreen"
          ? "Opened from the home screen."
          : "Opened in a browser tab."
      ),
      h.p.class("settings-help").children(describeFiles(model)),
      model.files.waiting && h.p.class("settings-help").children(
        "An update is ready. Finish recording, save your work and let sync finish. Close every Somna tab and window, then reopen the app."),
      h.p.class("settings-help").children(describeStorage(model.storage)),
      h.p.class("settings-help").children(describeReadiness(model)),
      Button(h, {
        onPress: OfflineStatusMessage.ClickedRefresh(),
        size: "sm",
        disabled: h.isRunning(CheckOffline)
      }).children(model.files.state === "missing" ? "Repair offline files" : "Check again")
    )
}).pipe(Component.provide(CheckOffline.layer))
