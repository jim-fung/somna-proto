/**
 * Sleep sessions as they were slept, with the tools to correct them.
 *
 * The parent passes the eligible dreams, the trainer records and the
 * configured sleep hours; everything shown follows from those. A correction
 * is never written at once: it is first shown as a review of what will
 * change, and only an explicit save sends it. Answers are never written here,
 * and no practice is ever created from a plan or a routine.
 *
 * Conventions for what is saved are documented in Sleep.ts: a recorded
 * session is an item of kind `session`, a manual assignment one of kind
 * `assignment`, and clearing an assignment writes it with `deleted: true`.
 */
import { Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { TrainingItem, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { Button, ChoiceGroup, Notice, SleepHours, TextField } from "../../../../packages/ui/src/index.ts"
import { Dream, headingOf } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import { SleepBasisTools } from "./SleepBasis.ts"
import { ReadClock, saveTraining } from "./Data.ts"
import {
  clockOf,
  formatDuration,
  fromLocalInput,
  manualAssignments,
  memberKey,
  sameLocalDay,
  sleepGroups,
  sleepStartNear,
  toLocalInput,
  ungrouped,
  zoneName,
  type SleepGroup,
} from "./Sleep.ts"

/** One dream or one practice, as the tools name it. */
const Target = Schema.Struct({ kind: Schema.Literals(["dream", "practice"]), id: Schema.String })
type Target = typeof Target.Type

const Props = Schema.Struct({
  ownerId: Schema.String,
  records: Schema.Array(TrainingRecord),
  dreams: Schema.Array(Dream),
  hours: SleepHours
})

/** A correction the person is preparing. Nothing is stored until it is saved. */
const Tool = UiSchema.TaggedEnum({
  /** A bedtime and wake time, or a nap, as the person remembers it. */
  Record: { start: Schema.String, end: Schema.String, label: Schema.String },
  /** Move one dream or practice into another session. `from` is the session it is listed under, or "" for none. */
  Move: { from: Schema.String, target: Schema.NullOr(Target), destination: Schema.String },
  /** Join another session into this one. */
  Merge: { sessionId: Schema.String, other: Schema.String },
  /** Divide a session at a given time. */
  Split: { sessionId: Schema.String, at: Schema.String },
  /** Let a manually placed dream or practice fall back where its time puts it. */
  Release: { target: Target }
})
type Tool = typeof Tool.Type

const Model = Schema.Struct({
  displayZone: Schema.optionalKey(Schema.String),
  tool: Schema.NullOr(Tool),
  /** What saving will do, once the correction has been checked. Null until then. */
  preview: Schema.NullOr(Schema.Array(Schema.String)),
  saving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String)
})
type Model = typeof Model.Type

const Message = UiSchema.TaggedEnum({
  ZoneChanged: { zone: Schema.String },
  ClickedRecord: {},
  /** The moment of the click, read by the command for the record tool's defaults. */
  Clock: { now: Schema.Number },
  ClickedMove: { sessionId: Schema.String },
  ClickedAssign: { target: Target },
  ClickedMerge: { sessionId: Schema.String },
  ClickedSplit: { sessionId: Schema.String },
  ClickedRelease: { target: Target },
  PickedTarget: { value: Schema.String },
  PickedSession: { value: Schema.String },
  ChangedStart: { value: Schema.String },
  ChangedEnd: { value: Schema.String },
  ChangedLabel: { value: Schema.String },
  ChangedAt: { value: Schema.String },
  ClickedPreview: {},
  ClickedSave: {},
  ClickedCancel: {},
  Saved: {},
  Failed: { message: Schema.String }
})
type Message = typeof Message.Type

/** What the save needs to know about each session: times and member ids, never any journal text. */
const MemberFact = Schema.Struct({ target: Target, at: Schema.Number })
const SessionFact = Schema.Struct({
  id: Schema.String,
  start: Schema.Number,
  end: Schema.Number,
  recorded: Schema.Boolean,
  note: Schema.NullOr(Schema.String),
  members: Schema.Array(MemberFact)
})
type SessionFact = typeof SessionFact.Type

// ---- Reading the props ------------------------------------------------------------------------

/** Only what counts for sleep: nothing cleared and nothing in conflict. */
const eligible = (records: ReadonlyArray<TrainingRecord>): ReadonlyArray<TrainingItem> =>
  records.filter((record) => record.item.deleted !== true && record.conflict === undefined).map((record) => record.item)

const practiceOf = (items: ReadonlyArray<TrainingItem>, id: string): TrainingItem | undefined =>
  items.find((item) => item.kind === "practice" && item.id === id)

const techniqueLabel = (technique: string | undefined): string => {
  switch (technique) {
    case "signs":
      return "Noticing signs"
    case "reality":
      return "Reality checks"
    case "targets":
      return "Targets"
    case "mild":
      return "MILD"
    case "wbtb":
      return "Wake back to bed"
    case "wild":
      return "WILD"
    case "stabilize":
      return "Stabilising"
    default:
      return "Practice"
  }
}

/** What a dream or practice is called in a list: its heading, or its technique and outcome. */
const labelOf = (target: Target, dreams: ReadonlyArray<Dream>, items: ReadonlyArray<TrainingItem>): string => {
  if (target.kind === "dream") {
    const dream = dreams.find((entry) => entry.id === target.id)
    return dream === undefined ? "Dream" : headingOf(dream)
  }
  const practice = practiceOf(items, target.id)
  if (practice === undefined) return "Practice"
  return [techniqueLabel(practice.technique), practice.outcome ?? ""].filter((part) => part !== "").join(" · ")
}

// Resolve the display zone when rendering, including after travel.
const formatDay = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })
const formatWeekday = (at: number) => new Date(at).toLocaleDateString("en-GB", { weekday: "long" })
const instant = (epoch: number): string => `${formatWeekday(epoch)} ${formatDay(epoch)}, ${clockOf(epoch)}`

/** `Wednesday 17 December, 23:00 – 07:00`, naming the second day when the session crosses midnight. */
const when = (group: { readonly start: number; readonly end: number }): string =>
  `${formatWeekday(group.start)} ${formatDay(group.start)}, ${clockOf(group.start)} – ${
    sameLocalDay(group.start, group.end) ? "" : `${formatDay(group.end)}, `
  }${clockOf(group.end)}`

/** Each session with its members and their times, for the review and the save. */
const factsOf = (dreams: ReadonlyArray<Dream>, items: ReadonlyArray<TrainingItem>, hours: SleepHours): ReadonlyArray<SessionFact> => {
  const time = new Map<string, number>([
    ...dreams.map((dream) => [memberKey("dream", dream.id), dream.createdAt] as const),
    ...items.filter((item) => item.kind === "practice").map((item) => [memberKey("practice", item.id), item.at] as const),
  ])
  return sleepGroups(dreams, items, hours).map((group) => ({
    id: group.id,
    start: group.start,
    end: group.end,
    recorded: group.recorded,
    note: group.note,
    members: [
      ...group.dreamIds.map((id) => ({ target: { kind: "dream" as const, id }, at: time.get(memberKey("dream", id)) ?? group.start })),
      ...group.practiceIds.map((id) => ({ target: { kind: "practice" as const, id }, at: time.get(memberKey("practice", id)) ?? group.start })),
    ].sort((a, b) => a.at - b.at),
  }))
}

const sessionOf = (facts: ReadonlyArray<SessionFact>, id: string): SessionFact | undefined => facts.find((fact) => fact.id === id)

const count = (members: ReadonlyArray<typeof MemberFact.Type>): string => {
  const dreams = members.filter((member) => member.target.kind === "dream").length
  const practice = members.length - dreams
  const parts: Array<string> = []
  if (dreams === 1) parts.push("1 dream")
  if (dreams > 1) parts.push(`${dreams} dreams`)
  if (practice === 1) parts.push("1 practice")
  if (practice > 1) parts.push(`${practice} practice`)
  return parts.length === 0 ? "nothing" : parts.join(" and ")
}

const keyToTarget = (value: string): Target | null => {
  const kind = value.startsWith("dream:") ? "dream" : value.startsWith("practice:") ? "practice" : null
  return kind === null ? null : { kind, id: value.slice(kind.length + 1) }
}

// ---- Checking a correction before anything is saved --------------------------------------------

/** What saving will do, in plain words, or why it cannot be saved yet. */
const review = (
  tool: Tool,
  facts: ReadonlyArray<SessionFact>,
  dreams: ReadonlyArray<Dream>,
  items: ReadonlyArray<TrainingItem>,
): { readonly lines: ReadonlyArray<string> } | { readonly error: string } => {
  switch (tool._tag) {
    case "Record": {
      const start = fromLocalInput(tool.start)
      const end = fromLocalInput(tool.end)
      if (start === null || end === null) return { error: "Enter when you went to sleep and when you woke up." }
      if (end <= start) return { error: "The wake time must come after bedtime." }
      const label = tool.label.trim()
      if (label.length > 40) return { error: "Keep the label under 40 characters." }
      return { lines: [`Records a session from ${instant(start)} to ${instant(end)}.`, ...(label === "" ? [] : [`Labels it “${label}”.`])] }
    }
    case "Move": {
      const session = sessionOf(facts, tool.destination)
      if (tool.target === null || session === undefined) return { error: "Choose the session it belongs to." }
      return { lines: [`Moves “${labelOf(tool.target, dreams, items)}” into ${when(session)}.`] }
    }
    case "Merge": {
      const into = sessionOf(facts, tool.sessionId)
      const other = sessionOf(facts, tool.other)
      if (into === undefined || other === undefined || other.id === into.id) {
        return { error: "Choose another session to join into this one." }
      }
      return {
        lines: [
          `Moves ${count(other.members)} from ${when(other)} into ${when(into)}.`,
          other.recorded
            ? `Removes the recorded session ${when(other)} afterwards.`
            : `The night ${when(other)} stays as the sleep hours set it.`
        ]
      }
    }
    case "Split": {
      const session = sessionOf(facts, tool.sessionId)
      const at = fromLocalInput(tool.at)
      if (session === undefined || at === null) return { error: "Choose a time inside the session." }
      if (at <= session.start || at >= session.end) return { error: "The time must fall inside the session." }
      const moved = session.members.filter((member) => member.at >= at)
      return {
        lines: [
          `Creates a session from ${instant(at)} to ${clockOf(session.end)}${sameLocalDay(at, session.end) ? "" : ` on ${formatDay(session.end)}`}.`,
          `Moves ${count(moved)} into it.`,
          ...(session.recorded ? [`Shortens ${when(session)} to end at ${clockOf(at)}.`] : [])
        ]
      }
    }
    case "Release":
      return { lines: [`Lets “${labelOf(tool.target, dreams, items)}” fall where its time puts it.`] }
  }
}

// ---- Saving -----------------------------------------------------------------------------------

/** The assignment that places a dream or practice in a session. */
const assignmentFor = (target: Target, sessionId: string, at: number, now: number, cleared = false): TrainingItem => ({
  id: target.kind === "dream" ? `assignment:dream:${target.id}` : `assignment:practice:${target.id}`,
  kind: "assignment",
  at,
  updatedAt: now,
  ...(cleared ? { deleted: true } : { sessionId, ...(target.kind === "dream" ? { dreamId: target.id } : {}) })
})

/** The items one correction writes. Only sessions and assignments: never an answer, a dream or a practice.
 * Runs inside the command's handler, so the revision time and new session ids belong to the write. */
const itemsFor = (tool: Tool, facts: ReadonlyArray<SessionFact>): ReadonlyArray<TrainingItem> => {
  const now = Date.now()
  switch (tool._tag) {
    case "Record": {
      const start = fromLocalInput(tool.start) ?? now
      const label = tool.label.trim()
      return [{
        id: `session:${crypto.randomUUID()}`,
        kind: "session",
        at: start,
        updatedAt: now,
        endAt: fromLocalInput(tool.end) ?? start,
        ...(label === "" ? {} : { note: label })
      }]
    }
    case "Move": {
      const session = sessionOf(facts, tool.destination)
      return tool.target === null || session === undefined ? [] : [assignmentFor(tool.target, session.id, session.start, now)]
    }
    case "Merge": {
      const into = sessionOf(facts, tool.sessionId)
      const other = sessionOf(facts, tool.other)
      if (into === undefined || other === undefined) return []
      return [
        ...other.members.map((member) => assignmentFor(member.target, into.id, into.start, now)),
        // The session that was joined is cleared under its own id, so no empty session is left behind.
        ...(other.recorded ? [{ id: other.id, kind: "session" as const, at: other.start, updatedAt: now, endAt: other.end, deleted: true }] : [])
      ]
    }
    case "Split": {
      const session = sessionOf(facts, tool.sessionId)
      const at = fromLocalInput(tool.at)
      if (session === undefined || at === null) return []
      const id = `session:${crypto.randomUUID()}`
      return [
        { id, kind: "session" as const, at, updatedAt: now, endAt: session.end },
        ...session.members.filter((member) => member.at >= at).map((member) => assignmentFor(member.target, id, at, now)),
        // A recorded session now ends where the new one begins. A night made from the hours cannot be shortened.
        ...(session.recorded
          ? [{ id: session.id, kind: "session" as const, at: session.start, updatedAt: now, endAt: at, ...(session.note === null ? {} : { note: session.note }) }]
          : [])
      ]
    }
    case "Release":
      return [assignmentFor(tool.target, "", now, now, true)]
  }
}

class SaveCorrection extends Command.Service<SaveCorrection>()("somna/trainer/SaveCorrection", {
  args: { ownerId: Schema.String, tool: Tool, facts: Schema.Array(SessionFact) },
  success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, tool, facts }) =>
    Effect.tryPromise(() => saveTraining(ownerId, itemsFor(tool, facts))).pipe(
      Effect.as(Message.Saved()),
      // The reason stays with the data layer; the screen says only that nothing changed.
      Effect.catch(() => Effect.succeed(Message.Failed({ message: "It couldn't be saved. Nothing has changed. Try again." })))
    )
  ))
}

// ---- The screen -------------------------------------------------------------------------------

/** Opens one of the tools. A changed tool starts over: the earlier review no longer applies. */
const open = (tool: Tool): Model => ({ tool, preview: null, saving: false, error: null, notice: null })

const closed: Model = { tool: null, preview: null, saving: false, error: null, notice: null }

const toolTitle = (tool: Tool): string => {
  switch (tool._tag) {
    case "Record":
      return "Record a session"
    case "Move":
      return "Move to another session"
    case "Merge":
      return "Merge sessions"
    case "Split":
      return "Split a session"
    case "Release":
      return "Return to automatic"
  }
}

/**
 * Sleep sessions in time order, with links to the dreams and the practice
 * inside each, the dreams and practice outside every session, and the tools
 * that correct a session. Every tool shows its effect first and saves only on request.
 */
export const Sessions = Html.component({
  name: "Sessions",
  props: Props,
  model: Model,
  message: Message,
  restore: false
}).make({
  init: () => closed,
  subscriptions: () => [
    Subscription.make("display-zone", Stream.mergeAll([
      Stream.make(null), Stream.fromEventListener(window, "focus"), Stream.fromEventListener(document, "visibilitychange")
    ], { concurrency: "unbounded" }).pipe(
      Stream.filter(() => !document.hidden), Stream.map(zoneName), Stream.changes,
      Stream.map(zone => Message.ZoneChanged({ zone }))))
  ],
  update: {
    ZoneChanged: ($, { zone }) => $.evolve({ displayZone: zone, preview: null }),
    ClickedRecord: ($) => $.run(ReadClock.make().pipe(Command.map(now => Message.Clock({ now })))),
    Clock: ($, { now }) =>
      open(Tool.Record({ start: toLocalInput(sleepStartNear($.props.hours, now) ?? now - 8 * 3_600_000), end: toLocalInput(now), label: "" })),
    ClickedMove: ($, { sessionId }) => open(Tool.Move({ from: sessionId, target: null, destination: "" })),
    ClickedAssign: ($, { target }) => open(Tool.Move({ from: "", target, destination: "" })),
    ClickedMerge: ($, { sessionId }) => open(Tool.Merge({ sessionId, other: "" })),
    ClickedSplit: ($, { sessionId }) => {
      const session = sessionOf(factsOf($.props.dreams, eligible($.props.records), $.props.hours), sessionId)
      return open(Tool.Split({ sessionId, at: session === undefined ? "" : toLocalInput(Math.round((session.start + session.end) / 2)) }))
    },
    ClickedRelease: ($, { target }) => open(Tool.Release({ target })),
    PickedTarget: ($, { value }) => {
      const tool = $.model.tool
      const target = keyToTarget(value)
      return tool !== null && tool._tag === "Move" && target !== null ? open(Tool.Move({ ...tool, target })) : $.model
    },
    PickedSession: ($, { value }) => {
      const tool = $.model.tool
      if (tool === null) return $.model
      if (tool._tag === "Move") return open(Tool.Move({ ...tool, destination: value }))
      if (tool._tag === "Merge") return open(Tool.Merge({ ...tool, other: value }))
      return $.model
    },
    ChangedStart: ($, { value }) => {
      const tool = $.model.tool
      return tool !== null && tool._tag === "Record" ? open(Tool.Record({ ...tool, start: value })) : $.model
    },
    ChangedEnd: ($, { value }) => {
      const tool = $.model.tool
      return tool !== null && tool._tag === "Record" ? open(Tool.Record({ ...tool, end: value })) : $.model
    },
    ChangedLabel: ($, { value }) => {
      const tool = $.model.tool
      return tool !== null && tool._tag === "Record" ? open(Tool.Record({ ...tool, label: value })) : $.model
    },
    ChangedAt: ($, { value }) => {
      const tool = $.model.tool
      return tool !== null && tool._tag === "Split" ? open(Tool.Split({ ...tool, at: value })) : $.model
    },
    ClickedPreview: ($) => {
      const tool = $.model.tool
      if (tool === null) return $.model
      const items = eligible($.props.records)
      const outcome = review(tool, factsOf($.props.dreams, items, $.props.hours), $.props.dreams, items)
      return "lines" in outcome ? $.evolve({ preview: [...outcome.lines], error: null }) : $.evolve({ preview: null, error: outcome.error })
    },
    ClickedSave: ($) => {
      const tool = $.model.tool
      if (tool === null || $.model.preview === null || $.model.saving) return $.model
      const items = eligible($.props.records)
      const facts = factsOf($.props.dreams, items, $.props.hours)
      const current = review(tool, facts, $.props.dreams, items)
      if (!("lines" in current) || JSON.stringify(current.lines) !== JSON.stringify($.model.preview)) {
        return $.evolve({ preview: null, error: "These sessions changed. Check the preview again." })
      }
      return $.evolve({ saving: true, error: null }).run(SaveCorrection.make({
        ownerId: $.props.ownerId,
        tool,
        facts: [...facts]
      }))
    },
    ClickedCancel: ($) => ($.model.saving ? $.model : closed),
    Saved: () => ({ tool: null, preview: null, saving: false, error: null, notice: "Sleep sessions updated." }),
    Failed: ($, { message }) => $.evolve({ saving: false, error: message })
  },
  view: (h, model) => {
    const { records, dreams, hours } = h.props
    const items = eligible(records)
    const groups = sleepGroups(dreams, items, hours)
    const loose = ungrouped(dreams, items, groups)
    const manual = manualAssignments(items)
    const facts = factsOf(dreams, items, hours)
    const tool = model.tool
    const busy = model.saving || h.isRunning(SaveCorrection)

    /** A labelled local date and time input; its value lives in the open tool. */
    const dateTimeField = (label: string, value: string, onChange: (value: string) => Message) =>
      h.label.class("mn-field").children(
        h.span.class("mn-label").children(label),
        h.input.class("mn-input").attr("type", "datetime-local").value(value).on("input", ({ value }) => onChange(value))
      )

    /** Every session but one, as choices. */
    const others = (except: string): ReadonlyArray<{ value: string; label: string }> =>
      facts.filter((fact) => fact.id !== except).map((fact) => ({ value: fact.id, label: when(fact) }))

    /** A dream as a link to its entry, or a practice by its technique and outcome. */
    const named = (target: Target) => {
      if (target.kind === "practice") return h.span.children(labelOf(target, dreams, items))
      const dream = dreams.find((entry) => entry.id === target.id)
      return dream === undefined
        ? h.span.children("Dream")
        : h.a.class("ss-link").attr("href", AppRoute.Dream.href({ params: { id: target.id } })).children(headingOf(dream))
    }

    /** One dream or practice with its time, and the buttons that place it or undo a manual placement. */
    const member = (target: Target, at: number, unassigned = false) =>
      h.li.class("ss-member").children(
        h.span.class("ss-member-text").children(
          named(target),
          h.time.class("ss-time").attr("datetime", new Date(at).toISOString()).children(clockOf(at))
        ),
        h.span.class("ss-actions").children(
          unassigned && Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedAssign({ target }) }).children("Move"),
          manual.has(memberKey(target.kind, target.id)) &&
            Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedRelease({ target }) }).children("Return to automatic")
        )
      )

    const toolPanel = tool === null ? null : h.section.class("ss-tool").attr("role", "region").attr("aria-label", toolTitle(tool)).children(
      h.h3.class("ss-tool-title").children(toolTitle(tool)),
      tool._tag === "Record" && h.div.class("ss-fields").children(
        dateTimeField("Went to sleep", tool.start, (value) => Message.ChangedStart({ value })),
        dateTimeField("Woke up", tool.end, (value) => Message.ChangedEnd({ value })),
        TextField(h, {
          key: "label",
          label: "Label (optional)",
          value: tool.label,
          error: null,
          maxlength: 40,
          placeholder: "Nap, Night shift",
          onUpdate: (value) => Message.ChangedLabel({ value })
        }),
        h.p.class("ss-help").children("A short label is enough. Please don't write names.")
      ),
      tool._tag === "Move" && h.div.class("ss-fields").children(
        tool.target === null && ChoiceGroup(h, {
          key: "target",
          value: "",
          label: "What should move",
          items: (sessionOf(facts, tool.from)?.members ?? []).map((entry) => ({
            value: memberKey(entry.target.kind, entry.target.id),
            label: `${labelOf(entry.target, dreams, items)} · ${clockOf(entry.at)}`
          })),
          onPicked: (value) => Message.PickedTarget({ value })
        }),
        tool.target !== null && h.p.class("ss-help").children(`Moving “${labelOf(tool.target, dreams, items)}”.`),
        tool.target !== null && ChoiceGroup(h, {
          key: "destination",
          value: tool.destination,
          label: "The session it belongs to",
          items: others(""),
          onPicked: (value) => Message.PickedSession({ value })
        })
      ),
      tool._tag === "Merge" && sessionOf(facts, tool.sessionId) !== undefined && h.div.class("ss-fields").children(
        h.p.class("ss-help").children(`Keep ${when(sessionOf(facts, tool.sessionId) as SessionFact)} and merge another session into it.`),
        ChoiceGroup(h, {
          key: "other",
          value: tool.other,
          label: "The session to merge in",
          items: others(tool.sessionId),
          onPicked: (value) => Message.PickedSession({ value })
        })
      ),
      tool._tag === "Split" && h.div.class("ss-fields").children(
        dateTimeField("Divide at", tool.at, (value) => Message.ChangedAt({ value })),
        h.p.class("ss-help").children("Everything from this time on goes into a new session. Check it before saving.")
      ),
      tool._tag === "Release" && h.p.class("ss-help").children(
        `“${labelOf(tool.target, dreams, items)}” goes back where its time puts it.`
      ),
      model.error !== null && Notice(h, { tone: "error", alert: true, children: [model.error] }),
      model.preview !== null && h.div.class("ss-preview").children(
        h.p.class("ss-preview-title").children("This will:"),
        h.ul.class("ss-preview-list").children(model.preview.map((line) => h.li.children(line)))
      ),
      h.div.class("ss-actions").children(
        model.preview === null
          ? Button(h, { size: "sm", onPress: Message.ClickedPreview(), disabled: busy }).children("Review changes")
          : Button(h, { size: "sm", variant: "primary", onPress: Message.ClickedSave(), disabled: busy }).children(model.saving ? "Saving…" : "Save"),
        Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedCancel(), disabled: model.saving }).children("Cancel")
      )
    )

    const empty = groups.length === 0 && loose.dreams.length === 0 && loose.practice.length === 0

    return h.section.class("ss").children(
      SleepBasisTools(h, { key: "grouping", props: { ownerId: h.props.ownerId, records, dreams } }),
      h.p.class("ss-help").children("Manual moves take priority over recorded sessions, then automatic nights."),
      model.notice !== null && Notice(h, { tone: "success", children: [model.notice] }),
      toolPanel,
      empty && h.p.class("ss-help").children("No sleep recorded yet. You can add a sleep period or nap at any time."),
      groups.length > 0 && h.ol.class("ss-list").attr("aria-label", "Sleep sessions, earliest first").children(
        groups.map((group) => {
          const fact = sessionOf(facts, group.id)
          const members = fact?.members ?? []
          return h.li.class("ss-session").children(
            h.div.class("ss-session-head").children(
              h.h3.class("ss-when").children(when(group)),
              h.span.class("ss-badge").children(group.recorded ? group.note ?? "Recorded" : "Night"),
              h.span.class("ss-length").children(formatDuration(group.end - group.start))
            ),
            group.offsetStart !== group.offsetEnd &&
              h.p.class("ss-help").children("The clocks changed during this sleep, so its length differs from what the wall-clock times suggest."),
            members.length === 0 && h.p.class("ss-help").children("Nothing recorded in this session."),
            members.length > 0 && h.ul.class("ss-members").children(members.map((entry) => member(entry.target, entry.at))),
            h.div.class("ss-actions").children(
              Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedMove({ sessionId: group.id }) }).children("Move an item"),
              Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedSplit({ sessionId: group.id }) }).children("Split"),
              Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedMerge({ sessionId: group.id }) }).children("Merge")
            )
          )
        })
      ),
      (loose.dreams.length > 0 || loose.practice.length > 0) && h.section.class("ss-loose").attr("role", "region").attr("aria-label", "Outside every sleep session").children(
        h.h3.class("ss-tool-title").children("Outside every sleep session"),
        h.p.class("ss-help").children("These fall in no session. Record the sleep they belong to, or move them into one."),
        h.ul.class("ss-members").children([
          ...loose.dreams.flatMap((id) => {
            const dream = dreams.find((entry) => entry.id === id)
            return dream === undefined ? [] : [member({ kind: "dream", id }, dream.createdAt, true)]
          }),
          ...loose.practice.flatMap((id) => {
            const practice = practiceOf(items, id)
            return practice === undefined ? [] : [member({ kind: "practice", id }, practice.at, true)]
          })
        ])
      ),
      h.div.class("ss-actions").children(
        Button(h, { size: "sm", onPress: Message.ClickedRecord(), disabled: busy }).children("Record a session")
      )
    )
  }
}).pipe(Component.provide([SaveCorrection.layer, ReadClock.layer]))
