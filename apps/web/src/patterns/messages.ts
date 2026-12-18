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

export const Selection = Schema.Struct({
  dataset: Dataset,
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
  /** Also show the period of the same length just before. */
  compare: Schema.Boolean,
  /** Which comparison group's dreams are listed; null lists every matching dream. */
  group: Schema.NullOr(Group)
})
export type Selection = typeof Selection.Type

export const defaultSelection = (dataset: Dataset = "personal"): Selection => ({
  dataset,
  list: false,
  include: [],
  mode: "all",
  exclude: [],
  focus: dataset === "sample" ? "Awe" : null,
  split: dataset === "sample" ? "Ocean" : null,
  range: 0,
  compare: false,
  group: null
})

export const PatternsMessage = UiSchema.TaggedEnum({
  RequestedRestore: {},
  ChoseView: { list: Schema.Boolean },
  Restored: { selection: Schema.NullOr(Selection) },
  ClickedRetry: {},
  ChoseDataset: { dataset: Dataset },
  /** In the all and any modes the tag joins the chosen tags; in the exclude mode the refused ones. */
  ClickedTag: { tag: Schema.String },
  ChoseMode: { mode: Mode },
  /** Compares this tag's share between the groups; choosing it again compares nothing. */
  ClickedFocus: { tag: Schema.String },
  ChoseSplit: { tag: Schema.NullOr(Schema.String) },
  ChoseRange: { days: RangeDays },
  ToggledCompare: {},
  ChoseGroup: { group: Schema.NullOr(Group) },
  ClickedClear: {}
})
export type PatternsMessage = typeof PatternsMessage.Type
