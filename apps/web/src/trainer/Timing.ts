import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/Moonlight.ts"
import { Technique, TrainingItem, type TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { saveTraining } from "./Data.ts"
import {
  CueMessage,
  CueModel,
  type Cue,
  type Permission,
  TimingMessage,
  TimingModel,
  timingProps,
  isClock
} from "./timing/model.ts"
import {
  type ClockFace,
  TimingChange,
  type TimingPlan,
  afterCue,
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
const ticks = (delay: number): Stream.Stream<number> => Stream.callback<number>(Effect.fnUntraced(function*(queue) {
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
      const onVisibility = (): void => (document.visibilityState === "visible" ? start() : stop())
      document.addEventListener("visibilitychange", onVisibility)
      if (document.visibilityState === "visible") start()
      return () => {
        stop()
        document.removeEventListener("visibilitychange", onVisibility)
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

/** A browser notification while Somna is open. The in-app cue shows whatever happens here. */
const notifyBrowser = (technique: Technique, at: number): void => {
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      new Notification("Somna", { body: "A reminder you planned is ready.", tag: "somna-timing" })
    }
  } catch {
    // The in-app cue is still on its way.
  }
}

// ------------------------------------------------------------ Timing tools

class LoadTiming extends Command.Service<LoadTiming>()("somna/trainer/timing/Load", {
  args: { ownerId: Schema.String },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) =>
    Effect.sync(() => TimingMessage.Loaded({ state: readTiming(ownerId), permission: permissionNow() }))
  ))
}

class ChangeTiming extends Command.Service<ChangeTiming>()("somna/trainer/timing/Change", {
  args: { ownerId: Schema.String, change: TimingChange },
  success: TimingMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, change }) =>
    Effect.sync(() => {
      const state = applyChange(readTiming(ownerId), change, Date.now())
      return TimingMessage.Changed({ state, stored: writeTiming(ownerId, state) })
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

type Notice = NonNullable<TimingModel["notice"]>

const emptyDraft = (): TimingModel["draft"] => ({ technique: "reality", kind: "clock", date: "", time: "", offset: -15 })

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
    now: Date.now(),
    notice: null
  }),
  update: {
    RequestedLoad: ($) => $.run(LoadTiming.make({ ownerId: $.props.ownerId })),
    Loaded: ($, { state, permission }) => ({ ...$.model, state, permission, loaded: true }),
    Ticked: ($, { now }) => {
      const wasDue = $.model.state.plans.some(p => p.timer && !p.paused && (p.at ?? Infinity) < now)
      return wasDue ? $.evolve({ now }).run(LoadTiming.make({ ownerId: $.props.ownerId })) : $.evolve({ now })
    },
    PickedTechnique: ($, { technique }) => ({ ...$.model, draft: { ...$.model.draft, technique } }),
    PickedKind: ($, { kind }) => ({ ...$.model, draft: { ...$.model.draft, kind }, notice: null }),
    EditedDate: ($, { value }) => ({ ...$.model, draft: { ...$.model.draft, date: value } }),
    EditedTime: ($, { value }) => ({ ...$.model, draft: { ...$.model.draft, time: value } }),
    PickedOffset: ($, { minutes }) => ({ ...$.model, draft: { ...$.model.draft, offset: minutes } }),
    Timer: ($, { minutes }) => {
      const now = Date.now()
      const plan: TimingPlan = { kind: "once", timer: true, id: crypto.randomUUID(), technique: $.model.draft.technique,
        createdAt: now, at: now + minutes * 60_000, paused: false }
      return $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "add", plan } }))
    },
    ClickedAdd: ($) => {
      const { draft, state, notice: previous } = $.model
      const now = Date.now()
      const base = { id: crypto.randomUUID(), technique: draft.technique, paused: false, createdAt: now }
      let plan: TimingPlan | null = null
      let notice: Notice | null = previous
      if (draft.kind === "clock") {
        if (isClock(draft.time)) plan = { ...base, kind: "clock", time: draft.time }
        else notice = "badTime"
      } else if (draft.kind === "bedtime") {
        if (state.bedtime === null) notice = "noBedtime"
        else plan = { ...base, kind: "bedtime", offset: draft.offset }
      } else {
        // A datetime-local value is read in the device's own zone.
        const at = new Date(draft.date).getTime()
        if (!Number.isFinite(at) || at <= now) notice = "badTime"
        else plan = { ...base, kind: "once", at }
      }
      return plan === null
        ? { ...$.model, notice }
        : $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "add", plan } }))
    },
    ClickedPause: ($, { id }) => {
      const plan = $.model.state.plans.find((other) => other.id === id)
      return plan === undefined
        ? $.model
        : $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "pause", id, paused: !plan.paused } }))
    },
    ClickedSkip: ($, { id }) => $.run(ChangeTiming.make({ ownerId: $.props.ownerId, change: { kind: "skip", id } })),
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
    Changed: ($, { state, stored }) => ({ ...$.model, state, loaded: true, bedtimeDraft: null, notice: stored ? null : "notStored" }),
    Decided: ($, { notice }) => ({ ...$.model, notice }),
    Practised: ($) => ({ ...$.model, notice: "practised" }),
    Permission: ($, { permission }) => ({ ...$.model, permission })
  },
  subscriptions: () => [
    Subscription.make("load", Stream.make(TimingMessage.RequestedLoad())),
    Subscription.make("ticks", Stream.map(ticks(TICK_MS), (now) => TimingMessage.Ticked({ now })))
  ],
  view: (h, model) => timingView(h, model, h.props.records)
}).pipe(Component.provide(Layer.mergeAll(LoadTiming.layer, ChangeTiming.layer, AllowNotifications.layer, LogPractice.layer)))

// --------------------------------------------------------------------- Cues

class CheckCues extends Command.Service<CheckCues>()("somna/trainer/timing/CheckCues", {
  args: { ownerId: Schema.String, showing: Schema.Boolean },
  success: CueMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, showing }) =>
    Effect.sync(() => {
      // One cue at a time: what is on screen stays until the person answers it.
      if (showing || document.hidden) return CueMessage.Checked({ cue: null })
      const state = readTiming(ownerId)
      const first = duePlans(state, Date.now())[0]
      if (first === undefined) return CueMessage.Checked({ cue: null })
      if (!writeTiming(ownerId, afterCue(state, first.plan.id, first.at))) return CueMessage.Checked({ cue: null })
      if (state.notify) notifyBrowser(first.plan.technique, first.at)
      const cue: Cue = { id: first.plan.id, technique: first.plan.technique, at: first.at }
      return CueMessage.Checked({ cue })
    })
  ))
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
    Ticked: ($) => $.run(CheckCues.make({ ownerId: $.props.ownerId, showing: $.model.cue !== null })),
    Checked: ($, { cue }) => cue === null ? $.model : { ...$.model, cue, outcome: null },
    ClickedDismiss: ($) => ({ ...$.model, cue: null, outcome: null }),
    ClickedPractise: ($) =>
      !$.model.cue || $.model.outcome === "saved" || $.model.outcome === "saving" ? $.model : $.evolve({ outcome: "saving" }).run(CuePractice.make({ ownerId: $.props.ownerId, technique: $.model.cue.technique })),
    Practised: ($) => ({ ...$.model, outcome: "saved" }),
    Failed: ($) => ({ ...$.model, outcome: "failed" })
  },
  subscriptions: () => [Subscription.make("ticks", Stream.map(ticks(4_000), (now) => CueMessage.Ticked({ now })))],
  view: (h, model) =>
    h.div.class("timing-cue-region").attr("role", "region").attr("aria-label", "Reminders").children(
      model.cue === null
        ? []
        : h.div.class("timing-cue").attr("role", "status").children(
            h.p.class("timing-cue-text").children(`${techniqueLabel(model.cue.technique)} · ${formatTime(model.cue.at)}`),
            h.p.class("timing-cue-note").children("A reminder you planned. Practise now if it suits, or dismiss it."),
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
}).pipe(Component.provide(Layer.mergeAll(CheckCues.layer, CuePractice.layer)))

export { clearTiming }
export type { ClockFace, TrainingRecord }
