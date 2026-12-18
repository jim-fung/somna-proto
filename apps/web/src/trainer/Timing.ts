import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/Moonlight.ts"
import { Technique, TrainingItem, type TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { saveTraining } from "./Data.ts"
import {
  CueMessage,
  CueModel,
  Draft,
  type Cue,
  type Permission,
  TimingMessage,
  TimingModel,
  timingProps,
  isClock
} from "./timing/model.ts"
import {
  type ClockFace,
  DUE_WINDOW_MS,
  localOccurrence,
  isSuggestion,
  interruptTimers,
  withMissed,
  TimingChange,
  type TimingPlan,
  applyChange,
  clearTiming,
  duePlans,
  emptyTiming,
  readTiming,
  techniqueLabel,
  writeTiming
} from "./timing/plan.ts"
import { formatTime } from "./timing/words.ts"
import { timingView } from "./timing/view.ts"
import { planChanged, takeCue } from "./timing/background-runtime.ts"

/**
 * Timing tools for the Trainer: daytime reminders a person plans themselves,
 * what to set by hand in the phone's Clock app, and the small cue that appears
 * in Somna when a reminder is due. Somna never sets an alarm, and nothing here
 * counts as practice until the person says they practised.
 */

const TICK_MS = 1_000

/**
 * The second hand of the reminders. It runs while the page is visible and
 * stops when it is hidden, and speaks at once when the page is visible again.
 */
const ticks = (delay: number, timerOwner?: string): Stream.Stream<number> => Stream.callback<number>(Effect.fnUntraced(function*(queue) {
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      let timer: ReturnType<typeof setInterval> | undefined
      const stop = (): void => {
        if (timer !== undefined) {
          clearInterval(timer)
          timer = undefined
        }
      }
      const start = (): void => {
        stop()
        Queue.offerUnsafe(queue, Date.now())
        timer = setInterval(() => Queue.offerUnsafe(queue, Date.now()), delay)
      }
      const suspend = () => {
        stop()
        if (timerOwner) interruptTimers(timerOwner)
      }
      const onVisibility = () => document.visibilityState === "visible" ? start() : suspend()
      document.addEventListener("visibilitychange", onVisibility)
      window.addEventListener("pagehide", suspend)
      window.addEventListener("pageshow", onVisibility)
      onVisibility()
      return () => {
        suspend()
        document.removeEventListener("visibilitychange", onVisibility)
        window.removeEventListener("pagehide", suspend)
        window.removeEventListener("pageshow", onVisibility)
      }
    }),
    (end) => Effect.sync(() => end())
  )
  yield* Effect.never
}))

/** Not asked yet is its own state: the browser has not been refused, it has not been asked. */
const permissionOf = (permission: "default" | "denied" | "granted"): Permission =>
  permission === "denied" || permission === "granted" ? permission : "default"

const permissionNow = (): Permission =>
  typeof Notification === "undefined" ? "unsupported" : permissionOf(Notification.permission)

// Browser permission, a request to show, and evidence of display are
// separate. Never send journal details or schedule background delivery.
let activeNotice: Pick<Notification, "close"> | undefined
const closeNotice = () => {
  const prior = activeNotice
  activeNotice = undefined
  try { prior?.close() } catch { /* The browser may have already retired it. */ }
}

const notifyBrowser = (ownerId: string): void => {
  if (permissionNow() !== "granted" || document.hidden) return
  const report = (delivery: "shown" | "unavailable") => {
    const state = readTiming(ownerId)
    if (state.notify && !state.remindersPaused) writeTiming(ownerId, { ...state, delivery })
  }
  closeNotice()
  try {
    const notice = new Notification("Somna", { body: "Time for a pause.", tag: "somna-timing" })
    activeNotice = notice
    notice.onshow = () => { if (notice === activeNotice) report("shown") }
    notice.onerror = () => { if (notice === activeNotice) report("unavailable") }
  } catch {
    // Some mobile browsers only support notifications through a worker.
    // This is a local request. It neither enrolls this device nor sends a push.
    const tag = "somna-timing"
    const token = crypto.randomUUID()
    let shown: Notification | undefined
    const attempt = { close: () => shown?.close() }
    activeNotice = attempt
    void (async () => {
      const registration = await navigator.serviceWorker?.getRegistration()
      if (activeNotice !== attempt || document.hidden) return
      if (!registration?.active) return report("unavailable")
      await registration.showNotification("Somna", {
        body: "Time for a pause.", icon: "/icon-192.png", tag, data: token
      })
      const notices = await registration.getNotifications({ tag })
      shown = notices.find(item => item.data === token)
      if (activeNotice !== attempt || document.hidden) return shown?.close()
      report(shown ? "shown" : "unavailable")
    })().catch(() => { if (activeNotice === attempt) report("unavailable") })
  }
}

// ------------------------------------------------------------ Timing tools

class LoadTiming extends Command.Service<LoadTiming>()("somna/trainer/timing/Load", {
  args: { ownerId: Schema.String },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) =>
    Effect.sync(() => {
      const now = Date.now()
      const current = readTiming(ownerId)
      const delayed = withMissed(current, now)
      const state = delayed.added && writeTiming(ownerId, delayed.state) ? delayed.state : current
      return TimingMessage.Loaded({ now, state, permission: permissionNow() })
    })
  ))
}

type Notice = NonNullable<TimingModel["notice"]>

/**
 * Applies one change and reports what is durable. A change that could not be
 * stored is not shown as made: the state reported is read back from storage,
 * so a plan that did not disappear is still seen, and `stored` says why.
 */
const commit = (ownerId: string, change: TimingChange): TimingMessage => {
  const before = readTiming(ownerId)
  const now = Date.now()
  const startsTimer = change.kind === "add" ? change.plan.timer :
    change.kind === "pause" && !change.paused && before.plans.some(p => p.timer && p.id === change.id)
  if (startsTimer && document.visibilityState !== "visible") {
    return TimingMessage.Loaded({ now, state: before, permission: permissionNow() })
  }
  const state = applyChange(before, change, now)
  const stored = writeTiming(ownerId, state)
  let notice: Notice | null = null
  if (stored) {
    planChanged(ownerId)
    if (change.kind === "notify" && change.value) notifyBrowser(ownerId)
    if (!state.notify || state.remindersPaused || change.kind === "remove" || change.kind === "pause") closeNotice()
    if (change.kind === "remove" && before.plans.some(p => p.id === change.id && isSuggestion(p))) notice = "cancelled"
    if ((change.kind === "bedtime" && before.plans.some(p => p.kind === "bedtime")) ||
      (change.kind === "days" && before.plans.some(p => p.id === change.id && isSuggestion(p)))) notice = "revised"
  }
  return TimingMessage.Changed({ now, state: readTiming(ownerId), stored, notice })
}

class ChangeTiming extends Command.Service<ChangeTiming>()("somna/trainer/timing/Change", {
  args: { ownerId: Schema.String, change: TimingChange },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, change }) => Effect.sync(() => commit(ownerId, change))))
}

/**
 * Adds the reminder being written. The clock is read and the identity is
 * made here, in the Command, never while updating state: replaying the same
 * message is the same step every time, and only this run is "now".
 */
class AddPlan extends Command.Service<AddPlan>()("somna/trainer/timing/AddPlan", {
  args: { ownerId: Schema.String, draft: Draft },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, draft }) =>
    Effect.sync(() => {
      const now = Date.now()
      const base = { id: crypto.randomUUID(), technique: draft.technique, paused: false, createdAt: now }
      let plan: TimingPlan | null = null
      let notice: Notice | null = null
      if (draft.kind === "clock") {
        if (isClock(draft.time)) plan = { ...base, kind: "clock", time: draft.time, days: draft.days }
        else notice = "badTime"
      } else if (draft.kind === "bedtime") {
        if (readTiming(ownerId).bedtime === null) notice = "noBedtime"
        else plan = { ...base, kind: "bedtime", offset: draft.offset, days: draft.days }
      } else {
        // A datetime-local value is read in the device's own zone.
        const once = localOccurrence(draft.date)
        if (!once || once.at <= now) notice = "badTime"
        else plan = { ...base, kind: "once", at: once.at, face: once.face }
      }
      return plan === null ? TimingMessage.Decided({ notice }) : commit(ownerId, { kind: "add", plan })
    })
  ))
}

/** Starts a timer from now. Its identity belongs to this run, so a timer is never started twice by one tap. */
class AddTimer extends Command.Service<AddTimer>()("somna/trainer/timing/AddTimer", {
  args: { ownerId: Schema.String, minutes: Schema.Number, technique: Technique },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, minutes, technique }) =>
    Effect.sync(() => {
      const now = Date.now()
      const plan: TimingPlan = {
        kind: "once", timer: true, id: crypto.randomUUID(), technique, createdAt: now,
        at: now + minutes * 60_000, paused: false
      }
      return commit(ownerId, { kind: "add", plan })
    })
  ))
}

class AllowNotifications extends Command.Service<AllowNotifications>()("somna/trainer/timing/Allow", {
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(() =>
    Effect.promise(async () => {
      try {
        return TimingMessage.Permission({ permission: permissionOf(await Notification.requestPermission()) })
      } catch {
        return TimingMessage.Permission({ permission: "unsupported" })
      }
    })
  ))
}

/** Records one practice now, for the technique the person says they practised. */
class LogPractice extends Command.Service<LogPractice>()("somna/trainer/timing/LogPractice", {
  args: { ownerId: Schema.String, technique: Technique },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, technique }) => {
    const at = Date.now()
    const item: TrainingItem = { id: crypto.randomUUID(), kind: "practice", outcome: "Practised", technique, at, updatedAt: at }
    return Effect.tryPromise({ try: () => saveTraining(ownerId, [item]), catch: () => undefined }).pipe(
      Effect.match({
        onSuccess: () => TimingMessage.Practised(),
        onFailure: () => TimingMessage.Decided({ notice: "failed" })
      })
    )
  }))
}

const emptyDraft = (): TimingModel["draft"] => ({ technique: "reality", kind: "clock", days: "every", date: "", time: "", offset: 330 })

/**
 * The Timing tools. Records are the account's training records; only practice
 * without a deletion or a conflict is ever counted.
 */
export const Timing = Html.component({
  name: "Timing",
  props: timingProps,
  model: TimingModel,
  message: TimingMessage,
  restore: false
}).make({
  init: () => ({
    state: emptyTiming(),
    loaded: false,
    draft: emptyDraft(),
    bedtimeDraft: null,
    permission: "default",
    // Unknown until the first tick: the clock is read by the tick, never while initialising.
    now: 0,
    notice: null
  }),
  update: {
    RequestedLoad: ($) => $.run(LoadTiming.make({ ownerId: $.props.ownerId })),
    Loaded: ($, { now, state, permission }) => ({ ...$.model, now, state, permission, loaded: true }),
    // The global cue component also consumes reminders and reports
    // notification errors. Refresh this view while it is visible.
    Ticked: ($) => $.run(LoadTiming.make({ ownerId: $.props.ownerId })),
    PickedDays: ($, { days }) => $.evolve({ draft: { ...$.model.draft, days } }),
    ChangedDays: ($, { id, days }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "days", id, days } })),
    PauseAll: ($, { suggestions, paused }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "pauseAll", suggestions, paused } })),
    UndoSkip: ($, { id }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "undoSkip", id } })),
    DismissMissed: ($) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "dismissMissed" } })),
    PickedTechnique: ($, { technique }) => ({ ...$.model, draft: { ...$.model.draft, technique } }),
    PickedKind: ($, { kind }) => ({ ...$.model, draft: { ...$.model.draft, kind }, notice: null }),
    EditedDate: ($, { value }) => ({ ...$.model, draft: { ...$.model.draft, date: value } }),
    EditedTime: ($, { value }) => ({ ...$.model, draft: { ...$.model.draft, time: value } }),
    PickedOffset: ($, { minutes }) => ({ ...$.model, draft: { ...$.model.draft, offset: minutes } }),
    // Adding reads the clock and makes the identity inside the Command, never here.
    Timer: ($, { minutes }) =>
      $.run(AddTimer.make({ ownerId: $.props.ownerId, minutes, technique: $.model.draft.technique })),
    ClickedAdd: ($) => $.run(AddPlan.make({ ownerId: $.props.ownerId, draft: $.model.draft })),
    ClickedPause: ($, { id }) => {
      const plan = $.model.state.plans.find((other) => other.id === id)
      return plan === undefined
        ? $.model
        : $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "pause", id, paused: !plan.paused } }))
    },
    ClickedSkip: ($, { id }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "skip", id } })),
    ClickedInAppOnly: ($, { id, value }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "inAppOnly", id, value } })),
    ClickedRemove: ($, { id }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "remove", id } })),
    EditedBedtime: ($, { value }) => ({ ...$.model, bedtimeDraft: value }),
    ClickedBedtime: ($) => {
      const time = $.model.bedtimeDraft
      return time === null || !isClock(time)
        ? $.model
        : $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "bedtime", time } }))
    },
    ClickedBedtimeClear: ($) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "bedtime", time: null } })),
    ClickedAllow: ($) => $.run(AllowNotifications.make()),
    ClickedNotify: ($) =>
      $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "notify", value: !$.model.state.notify } })),
    ClickedPractise: ($, { technique }) => $.run(LogPractice.make({ ownerId: $.props.ownerId, technique })),
    Changed: ($, { now, state, stored, notice }) => ({ ...$.model, now, state, loaded: true, bedtimeDraft: null, notice: stored ? notice : "notStored" }),
    Decided: ($, { notice }) => ({ ...$.model, notice }),
    Practised: ($) => ({ ...$.model, notice: "practised" }),
    Permission: ($, { permission }) => permission === "granted"
      ? $.evolve({ permission }).run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "notify", value: true } }))
      : $.evolve({ permission })
  },
  subscriptions: ({ props }) => [
    Subscription.make("load", Stream.make(TimingMessage.RequestedLoad())),
    Subscription.make("ticks", props.ownerId, () =>
      Stream.map(ticks(TICK_MS, props.ownerId), (now) => TimingMessage.Ticked({ now })))
  ],
  view: (h, model) => timingView(h, model, h.props.records, h.props.ownerId)
}).pipe(
  Component.provide(Layer.mergeAll(LoadTiming.layer, ChangeTiming.layer, AddPlan.layer, AddTimer.layer, AllowNotifications.layer, LogPractice.layer))
)

// --------------------------------------------------------------------- Cues

class CheckCues extends Command.Service<CheckCues>()("somna/trainer/timing/CheckCues", {
  args: { ownerId: Schema.String, showing: CueModel.fields.cue },
  success: CueMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, showing }) =>
    Effect.promise(async () => {
      if (document.hidden) return CueMessage.Checked({ cue: null })
      const now = Date.now()
      const { state, added } = withMissed(readTiming(ownerId), now)
      if (added && !writeTiming(ownerId, state)) return CueMessage.Checked({ cue: null })
      if (showing) {
        const expired = state.remindersPaused || now - showing.at >= DUE_WINDOW_MS ||
          (showing.recurring && !state.plans.some(plan => plan.id === showing.id && !plan.paused))
        if (expired) closeNotice()
        return expired ? CueMessage.Expired() : CueMessage.Checked({ cue: null })
      }
      const first = duePlans(state, now)[0]
      if (!first || !(await takeCue(ownerId, first))) return CueMessage.Checked({ cue: null })
      if (state.notify) notifyBrowser(ownerId)
      const cue: Cue = { id: first.plan.id, technique: first.plan.technique, at: first.at,
        recurring: first.plan.kind !== "once" }
      return CueMessage.Checked({ cue })
    })
  ))
}

class DismissNotice extends Command.Service<DismissNotice>()("somna/trainer/timing/Dismiss", {
  success: CueMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sync(() => {
    closeNotice()
    return CueMessage.Expired()
  })))
}

class CuePractice extends Command.Service<CuePractice>()("somna/trainer/timing/CuePractice", {
  args: { ownerId: Schema.String, technique: Technique },
  success: CueMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, technique }) => {
    const at = Date.now()
    const item: TrainingItem = { id: crypto.randomUUID(), kind: "practice", outcome: "Practised", technique, at, updatedAt: at }
    return Effect.tryPromise({ try: () => saveTraining(ownerId, [item]), catch: () => undefined }).pipe(
      Effect.match({ onSuccess: () => CueMessage.Practised(), onFailure: () => CueMessage.Failed() })
    )
  }))
}

/**
 * The reminder cue. Invisible until a planned moment arrives while the account
 * is open; then a discreet, dismissable note. It says what is due and never
 * promises anything about a closed phone.
 */
export const Cues = Html.component({
  name: "TimingCues",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: CueModel,
  message: CueMessage,
  restore: false
}).make({
  init: () => ({ cue: null, outcome: null }),
  update: {
    Ticked: ($) => $.model.outcome === "saving" ? $.model : $.run(CheckCues.make({ ownerId: $.props.ownerId, showing: $.model.cue })),
    Expired: () => ({ cue: null, outcome: null }),
    Checked: ($, { cue }) => cue === null ? $.model : { ...$.model, cue, outcome: null },
    ClickedDismiss: ($) => $.evolve({ cue: null, outcome: null }).run(DismissNotice.make()),
    ClickedPractise: ($) =>
      !$.model.cue || $.model.outcome === "saved" || $.model.outcome === "saving" ? $.model : $.evolve({ outcome: "saving" }).run(CuePractice.make({ ownerId: $.props.ownerId, technique: $.model.cue.technique })),
    Practised: ($) => ({ ...$.model, outcome: "saved" }),
    Failed: ($) => ({ ...$.model, outcome: "failed" })
  },
  subscriptions: () => [Subscription.make("ticks", ticks(4_000).pipe(
    Stream.map(now => CueMessage.Ticked({ now })), Stream.ensuring(Effect.sync(closeNotice))
  ))],
  view: (h, model) =>
    h.div.class("timing-cue-region").attr("role", "region").attr("aria-label", "Reminders").children(
      model.cue === null
        ? []
        : h.div.class("timing-cue").attr("role", "status").children(
            h.p.class("timing-cue-text").children(`${techniqueLabel(model.cue.technique)} · ${formatTime(model.cue.at)}`),
            h.p.class("timing-cue-note").children(model.outcome === "saved" ? "Practice recorded." :
              "Time for a pause. Practise when it suits you."),
            model.outcome === "failed" && h.p.class("timing-cue-note").children("The practice could not be saved. Try again from Trainer."),
            h.div.class("timing-cue-actions").children(
              Button(h, {
                variant: "tonal",
                size: "sm",
                onPress: CueMessage.ClickedPractise(),
                disabled: model.outcome === "saved" || model.outcome === "saving"
              }).children(model.outcome === "saved" ? "Practised" : "Practised just now"),
              Button(h, { variant: "quiet", size: "sm", onPress: CueMessage.ClickedDismiss() }).children("Dismiss")
            )
          )
    )
}).pipe(Component.provide(Layer.mergeAll(CheckCues.layer, CuePractice.layer, DismissNotice.layer)))

export { clearTiming }
export type { ClockFace, TrainingRecord }
