import { Schema } from "effect"

const Id = Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/))
export const LocalWipe = Schema.Struct({
  id: Id, recordedAt: Schema.Int, local: Schema.Boolean, pending: Schema.Boolean
})
export type LocalWipe = typeof LocalWipe.Type
export const CheckWipes = Schema.Array(Schema.Struct({ id: Id, local: Schema.Boolean }))
  .check(Schema.isMaxLength(24))
export const WipeReport = Schema.Struct({
  id: Id, checkedAt: Schema.Int,
  // No acknowledgement until the journal itself denies audio access.
  server: Schema.Literals(["removed", "failed", "unknown"]),
  backup: Schema.Literals(["excluded", "included", "none", "pending", "blocked"]),
  devices: Schema.Array(Schema.Struct({
    label: Schema.String, current: Schema.Boolean, active: Schema.Boolean, confirmedAt: Schema.NullOr(Schema.Int)
  })),
  requested: Schema.Boolean,
  jobs: Schema.Array(Schema.Struct({
    purpose: Schema.Literals(["transcribe", "tone"]),
    phase: Schema.Literals(["reserved", "dispatched", "not_sent", "uncertain", "completed"]),
    recipient: Schema.String, expires_at: Schema.Int, withdrawn_at: Schema.NullOr(Schema.Int)
  }))
})
export type WipeReport = typeof WipeReport.Type
