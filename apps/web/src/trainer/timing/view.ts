import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "../../../../../packages/ui/src/Moonlight.ts"
import { Technique, TrainingRecord } from "../../../../../packages/domain/src/training.ts"
import { isClock, TimingMessage, type Permission, type TimingModel } from "./model.ts"
import { Background } from "./Background.ts"
import { timerRemaining, type PlanDays, type PlanKind, type TimingPlan, durationLabel, isSuggestion, pausedOnDevice, skipFor, techniqueLabel, zoneName } from "./plan.ts"
import { clockAdvice, formatWhen, kindLabel, nextText, planLabel, recentPractice } from "./words.ts"

/**
 * The Timing tools as HTML: reminder status, the plans and their next times,
 * what to set by hand in the phone's Clock app, a form for a new plan, the
 * bedtime, and practice actually recorded. Pure functions.
 */

type M = typeof TimingMessage.Type
type H = Html.H<M>
type Part = View.Content<M> | string | false | null | undefined

/** Minutes before or after bedtime that can be picked. Negative is before. */
export const OFFSETS: ReadonlyArray<number> = [-60, -30, -15, 10, 20, 30, 60, 240, 300, 330, 360]

const TECHNIQUES: ReadonlyArray<Technique> = ["signs", "reality", "targets", "mild", "wbtb", "wild", "stabilize"]
const KINDS: ReadonlyArray<PlanKind> = ["clock", "bedtime", "once"]

const group = (h: H, title: string, help: string, ...body: ReadonlyArray<Part>) =>
  h.section.class("settings-group").children(
    h.h2.class("settings-title").children(title),
    h.p.class("settings-help").children(help),
    ...body
  )

const choice = (h: H, label: string, message: TimingMessage, on: boolean): Part =>
  h.button
    .attr("type", "button")
    .class("timing-choice", on && "is-on")
    .attr("aria-pressed", on ? "true" : "false")
    .on("click", message)
    .children(label)

const recurrence = (h: H, selected: PlanDays, id?: string) =>
  h.div.class("timing-choices").attr("role", "group").attr("aria-label", "Repeat").children(
    (["every", "weekdays", "weekends"] as const).map(days =>
      choice(h, days === "every" ? "Every day" : days === "weekdays" ? "Weekdays" : "Weekends",
        id ? TimingMessage.ChangedDays({ id, days }) : TimingMessage.PickedDays({ days }), days === selected))
  )

const permissionText = (permission: Permission, state: TimingModel["state"]): string => {
  switch (permission) {
    case "unsupported":
      return "Browser notifications are unavailable. Use in-app cues while Somna is open."
    case "denied":
      return "Browser notifications are blocked. You can change this in site settings. In-app cues remain available."
    case "default":
      return "In-app cues need no permission. If you opt in, Somna will try a neutral notification on this phone."
    case "granted":
      if (!state.notify) return "Permission granted. Notifications while open are off. In-app cues remain available."
      if (state.delivery === "unavailable") return "Permission granted. Delivery unavailable. In-app cues remain available."
      if (state.delivery === "shown") return "Permission granted. The browser reported showing the last notification while Somna was open."
      return "Permission granted. Delivery is unconfirmed. Keep Somna visible for in-app cues."
  }
}

const statusGroup = (h: H, model: TimingModel): Part =>
  group(
    h,
    "Reminders on this phone",
    "In-app cues appear while Somna is open. Background delivery is a separate choice below. Set wake-up alarms in your phone’s Clock.",
    h.p.class("settings-help").attr("role", "status").children(permissionText(model.permission, model.state)),
    model.permission === "default" && !model.state.remindersPaused &&
      Button(h, { variant: "tonal", size: "sm", onPress: TimingMessage.ClickedAllow() }).children("Allow and try browser notifications"),
    (model.permission === "granted" || model.state.notify) &&
      Button(h, { variant: "tonal", size: "sm", disabled: !model.state.notify && model.state.remindersPaused === true,
        onPress: TimingMessage.ClickedNotify() }).children(model.state.notify ? "Stop notifications while open" : "Try browser notifications while open"),
    Button(h, { variant: "ghost", size: "sm", onPress: TimingMessage.PauseAll({ suggestions: false, paused: !model.state.remindersPaused }) })
      .children(model.state.remindersPaused ? "Resume daytime reminders" : "Pause daytime reminders"),
    model.state.missed?.length ? h.div.class("timing-plan").children(
      h.p.class("timing-plan-name").children("Missed reminders"),
      model.state.missed.map(m => h.p.key(m.id).class("settings-help").children(techniqueLabel(m.technique), " · ", formatWhen(m.at, model.now))),
      h.p.class("settings-help").children("These cues have passed. No practice was logged. You can still practise in the library."),
      Button(h, { variant: "ghost", size: "sm", onPress: TimingMessage.DismissMissed() }).children("Dismiss missed reminders")
    ) : null
  )

/** Whether a daytime reminder is also delivered in the background. It is always shown while Somna is open. */
const background = (h: H, plan: TimingPlan): Part =>
  h.div.class("settings-help").children(
    h.label.class("ac-check").children(
      h.input.attrs({ type: "checkbox", "aria-label": "Include in background reminders · " + planLabel(plan) }).checked(!plan.inAppOnly)
        .on("change", ({ checked }) => TimingMessage.ClickedInAppOnly({ id: plan.id, value: !checked })),
      h.span.children("Include in background reminders")
    ),
    h.p.children(
      plan.inAppOnly === true
        ? "This plan stays on this device."
        : "Requires background reminders to be enabled on this device."
    )
  )

const planRow = (h: H, plan: TimingPlan, model: TimingModel): Part => {
  const global = pausedOnDevice(plan, model.state)
  const paused = global || plan.paused
  const skipped = skipFor(plan, model.state, model.now)
  const suggestion = isSuggestion(plan)
  const next = paused ? null : nextText(plan, model.state, model.now, zoneName())
  const unscheduled = plan.kind === "bedtime" && model.state.bedtime === null
  const advice = paused ? null : clockAdvice(plan, model.state, model.now)
  return h.li.key(plan.id).class("timing-plan").children(
    h.p.class("timing-plan-name").children(planLabel(plan)),
    skipped && h.p.class("settings-help").children("Skipped · ", formatWhen(skipped.at, model.now), " · ", new Date(skipped.at).toLocaleDateString("en-GB")),
    h.p.class("settings-help").attr("role", "status").children(
      paused ? "Paused until you resume."
        : next ? "Next · " + next.when
        : unscheduled ? "Choose a bedtime below to calculate this suggestion."
        : skipped ? "No other occurrence scheduled."
        : plan.kind === "once" ? "That moment has passed." : "No next time."
    ),
    plan.kind !== "once" && recurrence(h, plan.days ?? "every", plan.id),
    next !== null && next.note !== null && h.p.class("settings-help").children(next.note),
    advice !== null && h.p.class("settings-help").children(advice),
    !suggestion && background(h, plan),
    h.div.class("timing-actions").children(
      !global && Button(h, { variant: "tonal", size: "sm", onPress: TimingMessage.ClickedPause({ id: plan.id }) }).children(
        plan.paused ? "Resume" : "Pause"
      ),
      skipped && Button(h, { variant: "tonal", size: "sm", onPress: TimingMessage.UndoSkip({ id: plan.id }) }).children("Undo skip"),
      !paused && !skipped && next !== null &&
        Button(h, { variant: "ghost", size: "sm", onPress: TimingMessage.ClickedSkip({ id: plan.id }) }).children("Skip next"),
      !suggestion && Button(h, { variant: "ghost", size: "sm", onPress: TimingMessage.ClickedPractise({ technique: plan.technique }) }).children(
        "Practised just now"
      ),
      Button(h, { variant: "quiet", size: "sm", onPress: TimingMessage.ClickedRemove({ id: plan.id }) }).children(suggestion ? "Cancel suggestion" : "Remove")
    )
  )
}

const plansGroup = (h: H, model: TimingModel, suggestions: boolean): Part => {
  const plans = model.state.plans.filter(plan => !plan.timer && isSuggestion(plan) === suggestions)
  return group(
    h,
    suggestions ? "Clock suggestions" : "Daytime reminders",
    suggestions
      ? "Planning only. A change here leaves existing alarms in your phone’s Clock untouched. Check them separately after every change."
      : "Recording practice is a separate action. A reminder or timer never logs it for you.",
    suggestions && (plans.length > 0 || model.state.suggestionsPaused) &&
      Button(h, { size: "sm", variant: "tonal", onPress: TimingMessage.PauseAll({ suggestions, paused: !model.state.suggestionsPaused }) })
        .children(model.state.suggestionsPaused ? "Resume suggestions" : "Pause all suggestions"),
    plans.length === 0
      ? h.p.class("settings-help").children(suggestions ? "Choose Wake back to bed or a bedtime offset below." : "Add a reminder or start a timer below.")
      : h.ul.class("timing-plans").children(plans.map(plan => planRow(h, plan, model)))
  )
}

const timerRow = (h: H, plan: TimingPlan, now: number): Part => {
  const remaining = Math.ceil(timerRemaining(plan, now) / 1000)
  const finished = remaining === 0
  return h.div.key(plan.id).class("timing-plan").children(
    h.p.class("timing-plan-name").children(techniqueLabel(plan.technique)),
    h.p.class("settings-help").attr("role", "status").children(
      finished ? "Timer finished. No practice logged." :
        plan.paused ? "Timer paused. Resume when you’re ready." : "Running while this screen is visible."
    ),
    !finished && h.p.class("timing-plan-name").attrs({ role: "timer", "aria-live": "off" })
      .children(remaining === 1 ? "1 second remaining" : remaining + " seconds remaining"),
    h.div.class("timing-actions").children(
      !finished && Button(h, { size: "sm", onPress: TimingMessage.ClickedPause({ id: plan.id }) })
        .children(plan.paused ? "Resume timer" : "Pause timer"),
      Button(h, { variant: "quiet", size: "sm", onPress: TimingMessage.ClickedRemove({ id: plan.id }) })
        .children(finished ? "Dismiss timer" : "Stop without logging")
    )
  )
}

const addGroup = (h: H, model: TimingModel): Part => {
  const { draft } = model
  const timers = model.state.plans.filter(plan => plan.timer)
  const suggestion = draft.kind === "bedtime" || draft.technique === "wbtb"
  return group(
    h,
    suggestion ? "Add a Clock suggestion" : "Add a reminder",
    suggestion ? "This only calculates a time. Set the alarm yourself in Clock." : "Choose a technique and a time for a daytime cue.",
    h.div.class("timing-choices").attr("role", "group").attr("aria-label", "Technique").children(
      TECHNIQUES.map((technique) =>
        choice(h, techniqueLabel(technique), TimingMessage.PickedTechnique({ technique }), draft.technique === technique)
      )
    ),
    h.div.class("timing-choices").attr("role", "group").attr("aria-label", "When").children(
      KINDS.map((kind) => choice(h, kindLabel(kind), TimingMessage.PickedKind({ kind }), draft.kind === kind))
    ),
    draft.kind !== "once" && recurrence(h, draft.days),
    draft.kind === "clock" &&
      h.label.class("mn-field").children(
        h.span.class("mn-label").children("Time of day"),
        h.input
          .class("mn-input")
          .attr("type", "time").value(draft.time)
          .on("input", ({ value }) => TimingMessage.EditedTime({ value }))
      ),
    draft.kind === "bedtime" &&
      h.div.class("timing-choices").attr("role", "group").attr("aria-label", "Before or after bedtime").children(
        OFFSETS.map((minutes) =>
          choice(
            h,
            durationLabel(Math.abs(minutes)) + (minutes < 0 ? " before" : " after"),
            TimingMessage.PickedOffset({ minutes }),
            draft.offset === minutes
          )
        )
      ),
    draft.kind === "once" &&
      h.label.class("mn-field").children(
        h.span.class("mn-label").children("Date and time"),
        h.input
          .class("mn-input")
          .attr("type", "datetime-local").value(draft.date)
          .on("input", ({ value }) => TimingMessage.EditedDate({ value }))
      ),
    h.div.class("timing-actions").children(
      Button(h, { variant: "primary", size: "sm", onPress: TimingMessage.ClickedAdd() }).children(suggestion ? "Add suggestion" : "Add reminder")
    ),
    h.h3.class("settings-title").children("Practice timer"),
    h.p.class("settings-help").children("Leaving this screen pauses the timer. Finishing adds no practice or alarm."),
    timers.length > 0 ? h.div.class("timing-plans").children(timers.map(plan => timerRow(h, plan, model.now))) : h.div.class("timing-actions").children(
      [1, 5, 10].map(minutes => Button(h, { size: "sm", onPress: TimingMessage.Timer({ minutes }) }).children("Start " + minutes + " min"))
    )
  )
}

const bedtimeGroup = (h: H, model: TimingModel): Part => {
  const typed = model.bedtimeDraft ?? model.state.bedtime ?? ""
  const saved = model.state.bedtime
  return group(
    h,
    "Bedtime",
    "Choose a local bedtime. Repeat days refer to the bedtime date, even if the suggested time falls after midnight.",
    h.label.class("mn-field").children(
      h.span.class("mn-label").children("Bedtime"),
      h.input
        .class("mn-input")
        .attr("type", "time").value(typed)
        .on("input", ({ value }) => TimingMessage.EditedBedtime({ value }))
    ),
    h.div.class("timing-actions").children(
      Button(h, {
        variant: "tonal",
        size: "sm",
        onPress: TimingMessage.ClickedBedtime(),
        disabled: !isClock(typed) || typed === saved
      }).children(saved === null ? "Save bedtime" : "Change bedtime"),
      saved !== null &&
        h.span.class("settings-help").attr("role", "status").children(`Saved: ${saved}. You can change it whenever your nights change.`),
      saved !== null && Button(h, { variant: "quiet", size: "sm", onPress: TimingMessage.ClickedBedtimeClear() }).children("Clear bedtime")
    )
  )
}

const practiceGroup = (h: H, model: TimingModel, records: ReadonlyArray<TrainingRecord>): Part => {
  const summary = recentPractice(records, model.now)
  return group(
    h,
    "Practice, last 7 days",
    "Only practice you recorded, from this account. Planning and reminders count for nothing here.",
    summary.count === 0
      ? h.p.class("settings-help").children("No practice recorded in the last seven days.")
      : h.ul.class("timing-plans").children(
          summary.byTechnique.map((row) =>
            h.li.key(row.label).class("timing-practice").children(
              `${row.label}: ${row.count} ${row.count === 1 ? "time" : "times"}${row.around === null ? "" : `, around ${row.around}`}`
            )
          )
        )
  )
}

const noticeText: Record<NonNullable<TimingModel["notice"]>, string> = {
  notStored: "This browser could not save your change. Review the current settings.",
  cancelled: "Suggestion cancelled. No practice logged. Check your phone’s Clock separately to cancel any alarm.",
  revised: "Suggestion revised. Check your phone’s Clock for any alarm set to the old time.",
  practised: "Practice saved.",
  failed: "The practice could not be saved. Nothing was recorded; try again.",
  badTime: "Choose a time in the future first.",
  noBedtime: "Save a bedtime below first, or choose another kind of reminder."
}

/** The whole Timing tool. */
export const timingView = (h: H, model: TimingModel, records: ReadonlyArray<TrainingRecord>, ownerId: string): View.Content<M> =>
  h.div.class("timing").children(
    !model.loaded
      ? h.p.class("settings-help").attr("role", "status").children("Reading your reminders…")
      : [
          statusGroup(h, model),
          Background(h, { key: ownerId, props: { ownerId } }),
          model.notice !== null && h.p.class("settings-help").attr("role", "status").children(noticeText[model.notice]),
          plansGroup(h, model, false),
          plansGroup(h, model, true),
          addGroup(h, model),
          bedtimeGroup(h, model),
          practiceGroup(h, model, records)
        ]
  )
