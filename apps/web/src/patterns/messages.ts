import { Schema } from "effect"
import { UiSchema } from "effect/ui"

/**
 * What a person has chosen on Patterns. Everything here is view state: which
 * collection, which tags, which period. It is kept in memory for the signed-in
 * account only (see memory.ts) so the choices survive a visit to a dream.
 *
 * A chosen tag is its key, which a rename or a merge never changes, so a
 * choice made under an old name still counts. Labels are only for reading.
 */

export const Dataset = Schema.Literals(["personal", "sample"])
export type Dataset = typeof Dataset.Type

/** `all`: a dream carries every chosen tag. `any`: at least one. `exclude`: none of them. */
export const Mode = Schema.Literals(["all", "any", "exclude"])
export type Mode = typeof Mode.Type

/** Days in the period; 0 is all time. */
export const RangeDays = Schema.Literals([0, 7, 30, 90])
export type RangeDays = typeof RangeDays.Type

export const Group = Schema.Literals(["with", "without"])
export type Group = typeof Group.Type

const Tags = Schema.Array(Schema.String)

/**
 * A range of calendar days chosen by hand, as dates ("YYYY-MM-DD") in the
 * zone they were chosen in. `to` is included; a range whose dates are the
 * same is a single day. `zone` is the IANA zone the days are counted in,
 * recorded when the range was made so travel does not move it; null counts
 * in this device's zone.
 */
export const Window = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  zone: Schema.NullOr(Schema.String)
})
export type Window = typeof Window.Type

/** The range looked at, and the separate range it is compared with. */
export const Which = Schema.Literals(["first", "second"])
export type Which = typeof Which.Type

export const Selection = Schema.Struct({
  dataset: Dataset,
  basis: Schema.NullOr(Schema.String),
  list: Schema.Boolean,
  /** Tag keys a dream must (or may) carry, by mode. */
  include: Tags,
  mode: Mode,
  /** Tag keys a dream must not carry. */
  exclude: Tags,
  /** The key of the tag whose share is compared between the two groups. */
  focus: Schema.NullOr(Schema.String),
  /** The key of the tag that divides the dreams into a group with it and a group without. */
  split: Schema.NullOr(Schema.String),
  range: RangeDays,
  /** A range chosen by hand. When set it replaces the preset and can be a single day. */
  custom: Schema.NullOr(Window),
  /** A second range chosen apart from the first. Days in neither are outside that comparison. */
  second: Schema.NullOr(Window),
  /** Also show the period of the same length just before. */
  compare: Schema.Boolean,
  /** Which comparison group's dreams are listed; null lists every matching dream. */
  group: Schema.NullOr(Group)
})
export type Selection = typeof Selection.Type

export const defaultSelection = (dataset: Dataset = "personal"): Selection => ({
  dataset,
  basis: null,
  list: false,
  include: [],
  mode: "all",
  exclude: [],
  focus: dataset === "sample" ? "Awe" : null,
  split: dataset === "sample" ? "Ocean" : null,
  range: 0,
  custom: null,
  second: null,
  compare: false,
  group: null
})

export const SourceAnchor = Schema.Struct({ id: Schema.String, offset: Schema.Number, expanded: Schema.Array(Schema.Number) })
export type SourceAnchor = typeof SourceAnchor.Type

export const PatternsMessage = UiSchema.TaggedEnum({
  RequestedRestore: {},
  ChoseView: { list: Schema.Boolean },
  /** The account's choices, and where its reader stood, as they were left. */
  Restored: {
    selection: Schema.NullOr(Selection),
    source: Schema.NullOr(SourceAnchor),
    top: Schema.NullOr(Schema.Number)
  },
  ClickedRetry: {},
  ChoseDataset: { dataset: Dataset },
  /** In the all and any modes the tag joins the chosen tags; in the exclude mode the refused ones. */
  ClickedTag: { tag: Schema.String },
  ChoseMode: { mode: Mode },
  /** Compares this tag's share between the groups; choosing it again compares nothing. */
  ClickedFocus: { tag: Schema.String },
  ChoseSplit: { tag: Schema.NullOr(Schema.String) },
  ChoseRange: { days: RangeDays },
  /** One end of a hand-chosen range moved to this date. The other end follows when the order would reverse. */
  EditedWindow: { which: Which, edge: Schema.Literals(["from", "to"]), value: Schema.String },
  ClearedWindow: { which: Which },
  ToggledCompare: {},
  ChoseGroup: { group: Schema.NullOr(Group) },
  ClickedClear: {},
  /** A source was followed to its dream; where the page stood is kept for the way back. */
  FollowedSource: { source: SourceAnchor, top: Schema.Number, zone: Schema.String },
  /** A sample was opened to be read on its own. */
  OpenedSample: { id: Schema.String },
  ClosedSample: {}
})
export type PatternsMessage = typeof PatternsMessage.Type
