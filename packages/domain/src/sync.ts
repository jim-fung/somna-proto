import { LocalWipe, WipeReport } from "./wipes.ts"
import { Schema } from "effect"
import { DreamSchema, DREAM_LIMITS } from "./dream.ts"
import { VoiceItem } from "./voice.ts"
import { TrainingRecord } from "./training.ts"
import { Lifecycle, PolicyState, TrashAction } from "./retention.ts"

const Id = Schema.String.check(Schema.isBetweenLength(1, DREAM_LIMITS.idMaxLength))
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

// A recording's identity never changes. A terminal audio fence can accompany
// either the dream that survived confirmation or an otherwise empty discard.
const fields = {
  dream: Schema.NullOr(DreamSchema),
  recording: Schema.NullOr(VoiceItem),
  wiped: Schema.Boolean
}
export const SyncValue = Schema.Struct(fields)
export type SyncValue = typeof SyncValue.Type
export const SyncRecord = Schema.Struct({
  ...fields, id: Id, version: Count, ready: Schema.Boolean, conflicts: Schema.Array(SyncValue),
  life: Schema.optionalKey(Lifecycle)
})
export type SyncRecord = typeof SyncRecord.Type
const ApprovalDays = Schema.Literals([7, 30, 90])
const ApprovalScope = Schema.Literals(["cloud", "all"])
// Present keys came from the defaults. Omitted keys were explicit choices.
export const ApprovalOrigin = Schema.Struct({
  revision: Count, days: Schema.optionalKey(ApprovalDays), scope: Schema.optionalKey(ApprovalScope)
})
export type ApprovalOrigin = typeof ApprovalOrigin.Type
export const ApprovalDecision = Schema.Struct({
  id: Id, operationId: Id, revision: Count, createdAt: Count, approvedAt: Count,
  days: ApprovalDays, scope: ApprovalScope, nextDays: ApprovalDays, nextScope: ApprovalScope
})
export type ApprovalDecision = typeof ApprovalDecision.Type

export const staleDefaults = (origin: ApprovalOrigin, state: PolicyState) =>
  origin.revision > state.revision ||
  (origin.days !== undefined && origin.days !== state.policy.aiDays) ||
  (origin.scope !== undefined && origin.scope !== state.policy.aiScope)

export const SyncOperation = Schema.Struct({
  id: Id, operationId: Id, base: Count, resolve: Schema.Boolean, value: SyncValue,
  action: Schema.optionalKey(TrashAction),
  approval: Schema.optionalKey(ApprovalOrigin)
})
export type SyncOperation = typeof SyncOperation.Type

/** Receipt lookup sends opaque identifiers only. A superseded operation is
 * complete too, but its original content must never replace the current head. */
export const ReceiptRequest = Schema.Struct({ id: Id, operationId: Id })
export const OperationReceipt = Schema.Union([
  Schema.Struct({ state: Schema.Literal("missing") }),
  Schema.Struct({ state: Schema.Literals(["committed", "superseded"]), record: SyncRecord })
])
export type OperationReceipt = typeof OperationReceipt.Type

// Only the server mints the opaque continuation for a specific cursor.
export const SyncWindow = Schema.Struct({ upper: Count, expiresAt: Count, token: Schema.String })
export type SyncWindow = typeof SyncWindow.Type
/** The authenticated feed advertises the API and queued operation versions
 * understood by this server. Bump when a writer needs a new reader. */
export const syncFormats = { api: 2, operations: 2 } as const
export const ChangePage = Schema.Struct({
  formats: Schema.optionalKey(Schema.Struct({ api: Count, operations: Count })),
  serverNow: Schema.optionalKey(Count),
  cursor: Count, more: Schema.Boolean, records: Schema.Array(SyncRecord),
  settings: Schema.optionalKey(PolicyState), epoch: Schema.optionalKey(Schema.String),
  window: Schema.optionalKey(SyncWindow),
  // Only a completed replacement carries the full practice collection.
  baseline: Schema.optionalKey(Schema.Array(TrainingRecord))
})
export type ChangePage = typeof ChangePage.Type

export const MediaState = Schema.Struct({
  id: Id, createdAt: Count, bytes: Count, local: Schema.Boolean, original: Schema.Boolean,
  ready: Schema.Boolean, excluded: Schema.Boolean,
  received: Schema.optionalKey(Count), lowSpace: Schema.optionalKey(Schema.Boolean),
  expired: Schema.optionalKey(Schema.Boolean), expiresAt: Schema.optionalKey(Count)
})
export type MediaState = typeof MediaState.Type

export const ReplicaState = Schema.Struct({
  decisions: Schema.Array(ApprovalDecision),
  clockUncertain: Schema.Boolean,
  nextExpiry: Count, expiredIds: Schema.Array(Id), wipes: Schema.Array(LocalWipe),
  cursor: Count, pending: Schema.Array(SyncOperation), media: Schema.Array(MediaState), conflicts: Schema.Array(SyncRecord)
})
export type ReplicaState = typeof ReplicaState.Type

export const DownloadPolicy = Schema.Literals(["manual", "recent", "all"])
export type DownloadPolicy = typeof DownloadPolicy.Type
export const SyncStatus = Schema.Struct({
  decisions: Schema.optionalKey(Schema.Array(ApprovalDecision)),
  clockUncertain: Schema.optionalKey(Schema.Boolean),
  phase: Schema.Literals(["checking", "offline", "auth", "failed", "current"]),
  pending: Count, lastChecked: Count, policy: DownloadPolicy,
  // Local journal IDs only. Absent until the coordinator reads the device outbox.
  pendingIds: Schema.optionalKey(Schema.Array(Id)),
  wipes: Schema.Array(LocalWipe), reports: Schema.Array(WipeReport),
  media: Schema.Array(MediaState), conflicts: Schema.Array(SyncRecord), message: Schema.String, transferring: Schema.String
})
export type SyncStatus = typeof SyncStatus.Type

export const PART_BYTES = 256 * 1024
// Transfer the entire locally supported recording, even when it exceeds the AI input limit.
export const MAX_VOICE_BYTES = 96 * 1024 * 1024
export const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Transfer = Schema.String.check(Schema.isUUID(4))
export const DownloadStep = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("start"), transfer: Transfer, bytes: Count }),
  Schema.Struct({ kind: Schema.Literal("part"), transfer: Transfer, seq: Count, data: Schema.instanceOf(Uint8Array) }),
  Schema.Struct({ kind: Schema.Literal("publish"), transfer: Transfer })
])
export type DownloadStep = typeof DownloadStep.Type
export const Manifest = Schema.Struct({
  bytes: Count, sha256: Digest, transfer: Transfer,
  missing: Schema.Array(Count)
})
export type Manifest = typeof Manifest.Type
