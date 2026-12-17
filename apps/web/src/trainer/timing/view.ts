import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "../../../../../packages/ui/src/Moonlight.ts"
import { Technique, TrainingRecord } from "../../../../../packages/domain/src/training.ts"
import { isClock, TimingMessage, type Permission, type TimingModel } from "./model.ts"
import { type PlanKind, type TimingPlan, techniqueLabel, zoneName } from "./plan.ts"
import { clockAdvice, kindLabel, nextText, planLabel, recentPractice } from "./words.ts"

/**
 * The Timing tools as HTML: reminder status, the plans and their next times,
 * what to set by hand in the phone's Clock app, a form for a new plan, the
 * bedtime, and practice actually recorded. Pure functions.
 */

type M = typeof TimingMessage.Type
type H = Html.H<M>
type Part = View.Content<M> | string | false | null | undefined

/** Minutes before or after bedtime that can be picked. Negative is before. */
export const OFFSETS: ReadonlyArray<number> = [-60, -30, -15, 10, 20, 30, 60, 240, 300, 360]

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

/** What the browser allows, said plainly. None of these is the same as a reminder being switched off. */
const permissionText = (permission: Permission, notify: boolean): string => {
  switch (permission) {
    case "unsupported":
      return "This browser cannot show notifications. Reminders appear inside Somna only, while it is open."
    case "denied":
      return "Browser notifications are blocked for this site. Reminders appear inside Somna only, while it is open."
    case "default":
      return "Browser notifications are not allowed yet. Until you allow them, reminders appear inside Somna only."
    case "granted":
      return notify
        ? "Somna will also try a browser notification. This may be unavailable on some phones."
        : "Browser notifications are allowed but switched off here. Reminders appear inside Somna only."
  }
}

const statusGroup = (h: H, model: TimingModel): Part =>
  group(
    h,
    "Reminders",
    "Keep Somna visible for reminders. Set, edit or cancel wake-up alarms in your phone’s Clock.",
    h.p.class("settings-help").attr("role", "status").children(permissionText(model.permission, model.state.notify)),
    model.permission === "default" &&
      Button(h, { variant: "tonal", size: "sm", onPress: TimingMessage.ClickedAllow() }).children("Allow browser notifications"),
    model.permission === "granted" &&
      choice(
        h,
        model.state.notify ? "Browser notification while open: on" : "Browser notification while open: off",
        TimingMessage.ClickedNotify(),
        model.state.notify
      )
  )

const planRow = (h: H, plan: TimingPlan, model: TimingModel): Part => {
  const next = plan.paused ? null : nextText(plan, model.state, model.now, zoneName())
  const unscheduled = plan.kind === "bedtime" && model.state.bedtime === null
  const advice = plan.paused ? null : clockAdvice(plan, model.state, model.now)
  return h.li.key(plan.id).class("timing-plan").children(
    h.p.class("timing-plan-name").children(planLabel(plan),
      plan.timer && " · Timer · " + Math.ceil(Math.max(0, plan.paused ? plan.remaining ?? 0 : (plan.at ?? 0) - model.now) / 1000) + " s"),
    h.p.class("settings-help").attr("role", "status").children(
      plan.paused
        ? "Paused until you resume."
        : next === null
          ? unscheduled
            ? "Choose a bedtime below to time this reminder."
            : plan.kind === "once" ? "That moment has passed. Remove it when you no longer need it." : "No next time."
          : `Next: ${next.when}`
    ),
    next !== null && next.note !== null && h.p.class("settings-help").children(next.note),
    advice !== null && h.p.class("settings-help").children(advice),
    h.div.class("timing-actions").children(
      Button(h, { variant: "tonal", size: "sm", onPress: TimingMessage.ClickedPause({ id: plan.id }) }).children(
        plan.paused ? "Resume" : "Pause"
      ),
      !plan.paused &&
        next !== null &&
        Button(h, { variant: "ghost", size: "sm", onPress: TimingMessage.ClickedSkip({ id: plan.id }) }).children("Skip next"),
      Button(h, { variant: "ghost", size: "sm", onPress: TimingMessage.ClickedPractise({ technique: plan.technique }) }).children(
        "Practised just now"
      ),
      Button(h, { variant: "quiet", size: "sm", onPress: TimingMessage.ClickedRemove({ id: plan.id }) }).children("Remove")
    )
  )
}

const plansGroup = (h: H, model: TimingModel): Part =>
  group(
    h,
    "Daytime reminders",
    "Each reminder covers one technique. Record practice after you finish.",
    model.state.plans.length === 0
      ? h.p.class("settings-help").children("No reminders yet. Add one below.")
      : h.ul.class("timing-plans").children(model.state.plans.map((plan) => planRow(h, plan, model)))
  )

const addGroup = (h: H, model: TimingModel): Part => {
  const { draft } = model
  return group(
    h,
    "Add a reminder",
    "Choose a technique, then when it should come. A bedtime reminder needs a saved bedtime.",
    h.div.class("timing-choices").attr("role", "group").attr("aria-label", "Technique").children(
      TECHNIQUES.map((technique) =>
        choice(h, techniqueLabel(technique), TimingMessage.PickedTechnique({ technique }), draft.technique === technique)
      )
    ),
    h.div.class("timing-choices").attr("role", "group").attr("aria-label", "When").children(
      KINDS.map((kind) => choice(h, kindLabel(kind), TimingMessage.PickedKind({ kind }), draft.kind === kind))
    ),
    draft.kind === "clock" &&
      h.label.class("mn-field").children(
        h.span.class("mn-label").children("Time of day"),
        h.input
          .class("mn-input")
          .attrs({ type: "time", value: draft.time })
          .on("input", ({ value }) => TimingMessage.EditedTime({ value }))
      ),
    draft.kind === "bedtime" &&
      h.div.class("timing-choices").attr("role", "group").attr("aria-label", "Before or after bedtime").children(
        OFFSETS.map((minutes) =>
          choice(
            h,
            minutes < 0 ? `${-minutes} min before` : minutes >= 60 ? `${minutes / 60} h after` : `${minutes} min after`,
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
          .attrs({ type: "datetime-local", value: draft.date })
          .on("input", ({ value }) => TimingMessage.EditedDate({ value }))
      ),
    h.div.class("timing-actions").children(
      Button(h, { variant: "primary", size: "sm", onPress: TimingMessage.ClickedAdd() }).children("Add reminder")
    ),
    h.h3.class("settings-title").children("Practice timer"),
    h.p.class("settings-help").children("Keep Somna visible. A cue for " + techniqueLabel(draft.technique) + " will appear here when the timer ends."),
    h.div.class("timing-actions").children(
      [1, 5, 10].map(minutes => Button(h, { size: "sm", onPress: TimingMessage.Timer({ minutes }) }).children("Start " + minutes + " min"))
    )
  )
}

const bedtimeGroup = (h: H, model: TimingModel): Part => {
  const typed = model.bedtimeDraft ?? ""
  const saved = model.state.bedtime
  return group(
    h,
    "Bedtime",
    "The time you actually go to sleep. Bedtime reminders count from it, before or after.",
    h.label.class("mn-field").children(
      h.span.class("mn-label").children("Bedtime"),
      h.input
        .class("mn-input")
        .attrs({ type: "time", value: typed })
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
  notStored: "This browser refused to keep the change. It holds only while this page stays open.",
  practised: "Practice saved.",
  failed: "The practice could not be saved. Nothing was recorded; try again.",
  badTime: "Choose a time in the future first.",
  noBedtime: "Save a bedtime below first, or choose another kind of reminder."
}

/** The whole Timing tool. */
export const timingView = (h: H, model: TimingModel, records: ReadonlyArray<TrainingRecord>): View.Content<M> =>
  h.div.class("timing").children(
    !model.loaded
      ? h.p.class("settings-help").attr("role", "status").children("Reading your reminders…")
      : [
          statusGroup(h, model),
          model.notice !== null && h.p.class("settings-help").attr("role", "status").children(noticeText[model.notice]),
          plansGroup(h, model),
          addGroup(h, model),
          bedtimeGroup(h, model),
          practiceGroup(h, model, records)
        ]
  )
