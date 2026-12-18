import { Schema } from "effect"
import { DREAM_LIMITS, OwnerIdSchema, SaveInputSchema } from "../../domain/src/dream.ts"
import { TrashAction } from "../../domain/src/retention.ts"
import { ChangePage, SyncOperation, SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import { TrainingItem, TrainingRecord } from "../../domain/src/training.ts"
import { ReviewChoices, VoiceApproval } from "../../domain/src/voice.ts"
import type { JournalErrorCode } from "./errors.ts"

const RequestId = Schema.Int
const OperationId = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, 64)))
const RecordingId = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, DREAM_LIMITS.idMaxLength)))
const NonNegative = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))
const VoiceText = Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.textMaxLength)))
const VoiceTag = Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.tagMaxLength)))
const VoiceTags = Schema.Array(VoiceTag).pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.maxTags)))
const VoiceMime = Schema.declare(
  (value): value is string => typeof value === "string" && value.startsWith("audio/") && value.length <= 128,
)

export const VoiceStartSchema = Schema.Struct({
  id: RecordingId,
  createdAt: NonNegative,
  mime: VoiceMime,
  tags: VoiceTags,
  live: Schema.optionalKey(Schema.Boolean),
})

export const VoicePatchSchema = Schema.Struct({
  durationMs: Schema.optionalKey(NonNegative),
  playableMs: Schema.optionalKey(NonNegative),
  interrupted: Schema.optionalKey(Schema.Boolean),
  tags: Schema.optionalKey(VoiceTags),
  notes: Schema.optionalKey(VoiceText),
  transcript: Schema.optionalKey(VoiceText),
  tone: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(240)))),
  toneApproved: Schema.optionalKey(Schema.Boolean),
  analysisUntil: Schema.optionalKey(NonNegative),
  review: Schema.optionalKey(ReviewChoices),
})

/** Everything the page may ask the database worker to do. Decoded again in the worker. */
export const JournalRequestSchema = Schema.Union([
  Schema.Struct({ id: RequestId, type: Schema.Literal("probe"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("list"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("save"), ownerId: OwnerIdSchema, input: SaveInputSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("lookup"), ownerId: OwnerIdSchema, operationId: OperationId }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("close") }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("voice-begin"), ownerId: OwnerIdSchema, start: VoiceStartSchema }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("voice-append"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    sequence: NonNegative,
    data: Schema.instanceOf(Uint8Array),
    durationMs: NonNegative,
  }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("voice-update"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    patch: VoicePatchSchema,
    expectedRevision: NonNegative,
  }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("voice-keep"), ownerId: OwnerIdSchema, recordingId: RecordingId, expectedRevision: NonNegative, playableMs: Schema.optionalKey(NonNegative) }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("voice-list"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("voice-get"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("voice-audio"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("voice-confirm"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    expectedRevision: NonNegative,
    operationId: OperationId,
    text: VoiceText,
    tags: VoiceTags,
    approval: Schema.optionalKey(VoiceApproval),
    moveToTrash: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("voice-discard"), ownerId: OwnerIdSchema, recordingId: RecordingId, expectedRevision: NonNegative }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-state"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-receive"), ownerId: OwnerIdSchema, page: ChangePage }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-ack"), ownerId: OwnerIdSchema, operation: SyncOperation, record: SyncRecord }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("replica-download"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    data: Schema.instanceOf(Uint8Array),
  }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-evict"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("replica-resolve"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    version: NonNegative,
    value: SyncValue,
  }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-trash-list"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-trash"), ownerId: OwnerIdSchema, recordingId: RecordingId, action: TrashAction }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("replica-settings"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("clear-preview"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("clear"), ownerId: OwnerIdSchema, token: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("training-state"), ownerId: OwnerIdSchema }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("training-write"),
    ownerId: OwnerIdSchema,
    items: Schema.Array(TrainingItem),
    resolve: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    id: RequestId,
    type: Schema.Literal("training-receive"),
    ownerId: OwnerIdSchema,
    records: Schema.Array(TrainingRecord),
    operationId: Schema.optionalKey(OperationId),
  }),
])

export type JournalRequest = typeof JournalRequestSchema.Type
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never
/** A request before the facade attaches its reply id. */
export type JournalCommand = WithoutId<JournalRequest>

export type JournalResponse =
  | { readonly type: "ready" }
  | { readonly type: "busy" }
  | { readonly type: "failed" }
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly code: JournalErrorCode }
