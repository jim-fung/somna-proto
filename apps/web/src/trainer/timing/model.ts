import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Dream } from "../../domain/Dream.ts"
import { Technique, TrainingRecord } from "../../../../../packages/domain/src/training.ts"
import { ClockTime, PlanDays, PlanKind, TimingState } from "./plan.ts"

/** The model and messages of the Timing tools, shared by the components and their view. */

/** What the browser says about notifications. Each is a different, honest state; none is simply "off". */
export const Permission = Schema.Literals(["unsupported", "denied", "default", "granted"])
export type Permission = typeof Permission.Type

/** A reminder being written. */
export const Draft = Schema.Struct({
  technique: Technique,
  kind: PlanKind,
  days: PlanDays,
  /** A datetime-local field value: "YYYY-MM-DDTHH:mm". */
  date: Schema.String,
  /** "HH:MM", or empty until one is chosen. */
  time: Schema.String,
  offset: Schema.Number
})
export type Draft = typeof Draft.Type

export const TimingModel = Schema.Struct({
  state: TimingState,
  loaded: Schema.Boolean,
  draft: Draft,
  /** The bedtime being typed; null leaves the saved one as it is. */
  bedtimeDraft: Schema.NullOr(Schema.String),
  permission: Permission,
  /** Read on every tick, so "next" times stay true while the page is open. */
  now: Schema.Number,
  /** Null, or the last thing that happened. */
  notice: Schema.NullOr(Schema.Literals(["notStored", "practised", "failed", "badTime", "noBedtime", "cancelled", "revised"]))
})
export type TimingModel = typeof TimingModel.Type

export const TimingMessage = UiSchema.TaggedEnum({
  RequestedLoad: {},
  Timer: { minutes: Schema.Number },
  Loaded: { now: Schema.Number, state: TimingState, permission: Permission },
  Ticked: { now: Schema.Number },
  PickedTechnique: { technique: Technique },
  PickedKind: { kind: PlanKind },
  PickedDays: { days: PlanDays },
  ChangedDays: { id: Schema.String, days: PlanDays },
  PauseAll: { suggestions: Schema.Boolean, paused: Schema.Boolean },
  UndoSkip: { id: Schema.String },
  DismissMissed: {},
  EditedDate: { value: Schema.String },
  EditedTime: { value: Schema.String },
  PickedOffset: { minutes: Schema.Number },
  ClickedAdd: {},
  ClickedPause: { id: Schema.String },
  ClickedSkip: { id: Schema.String },
  ClickedRemove: { id: Schema.String },
  ClickedInAppOnly: { id: Schema.String, value: Schema.Boolean },
  EditedBedtime: { value: Schema.String },
  ClickedBedtime: {},
  ClickedBedtimeClear: {},
  ClickedAllow: {},
  ClickedNotify: {},
  ClickedPractise: { technique: Technique },
  Changed: { notice: TimingModel.fields.notice, now: Schema.Number, state: TimingState, stored: Schema.Boolean },
  Practised: {},
  Decided: { notice: TimingModel.fields.notice },
  Permission: { permission: Permission }
})
export type TimingMessage = typeof TimingMessage.Type

/** A reminder on screen. */
export const Cue = Schema.Struct({ id: Schema.String, technique: Technique, at: Schema.Number, recurring: Schema.Boolean })
export type Cue = typeof Cue.Type

export const CueModel = Schema.Struct({
  cue: Schema.NullOr(Cue),
  /** Set once the person said they practised, or when that could not be saved. */
  outcome: Schema.NullOr(Schema.Literals(["saving", "saved", "failed"]))
})
export type CueModel = typeof CueModel.Type

export const CueMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  /** Checked says which reminder is due now; null when none is or the one shown stays. */
  Checked: { cue: Schema.NullOr(Cue) },
  Expired: {},
  ClickedDismiss: {},
  ClickedPractise: {},
  Practised: {},
  Failed: {}
})
export type CueMessage = typeof CueMessage.Type

export const timingProps = Schema.Struct({
  ownerId: Schema.String,
  records: Schema.Array(TrainingRecord),
  dreams: Schema.optionalKey(Schema.Array(Dream))
})

export const isClock = (value: string): value is ClockTime => /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
