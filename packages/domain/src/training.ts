import { Schema } from "effect"

export const techniques = ["signs", "reality", "targets", "mild", "wbtb", "wild", "stabilize"] as const
export const Technique = Schema.Literals(techniques)
export type Technique = typeof Technique.Type
export const Frequency = Schema.Literals(["dream", "session", "manual"])
export type Frequency = typeof Frequency.Type
const Key = Schema.String.check(Schema.isPattern(/^[\w.:-]{1,180}$/))
const Instant = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }))
const Revision = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))

// One stable identity per setting, invitation or activity. The time of an
// activity is independent of when an offline edit reached the server.
export const TrainingItem = Schema.Struct({
  id: Key,
  kind: Schema.Literals(["routine", "practice", "answer", "session", "plan", "assignment", "step", "tags"]),
  at: Instant,
  updatedAt: Instant,
  technique: Schema.optionalKey(Technique),
  dreamId: Schema.optionalKey(Key),
  sessionId: Schema.optionalKey(Key),
  outcome: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
  note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  values: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(240))).check(Schema.isMaxLength(128))),
  frequency: Schema.optionalKey(Frequency),
  enabled: Schema.optionalKey(Schema.Boolean),
  endAt: Schema.optionalKey(Instant),
  deleted: Schema.optionalKey(Schema.Boolean)
})
export type TrainingItem = typeof TrainingItem.Type
export const TrainingRecord = Schema.Struct({
  item: TrainingItem,
  version: Revision,
  conflict: Schema.optionalKey(TrainingItem)
})
export type TrainingRecord = typeof TrainingRecord.Type
export const TrainingEdit = Schema.Struct({
  item: TrainingItem, base: Revision, operationId: Key, resolve: Schema.Boolean
})
export type TrainingEdit = typeof TrainingEdit.Type
export const TrainingBatch = Schema.Struct({ records: Schema.Array(TrainingRecord) })
export type TrainingBatch = typeof TrainingBatch.Type

export const removedItem = (item: TrainingItem): TrainingItem =>
  ({ id: item.id, kind: item.kind, at: item.at, updatedAt: item.updatedAt, deleted: true })
export const unlinkDream = (item: TrainingItem): TrainingItem => {
  if (item.kind !== "practice") return removedItem(item)
  const { dreamId: _, ...independent } = item
  return independent
}
