import { Schema } from "effect"
import { DREAM_LIMITS, DreamSchema, OwnerIdSchema, prepareEntry, SaveInputSchema } from "../../domain/src/dream.ts"
import { PolicyState, TrashAction, TrashItem } from "../../domain/src/retention.ts"
import { ApprovalDecision, ChangePage, Digest, DownloadStep, ReplicaState, SyncOperation, SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import { TrainingEdit, TrainingItem, TrainingRecord } from "../../domain/src/training.ts"
import { ReviewChoices, VoiceApproval, VoiceItem } from "../../domain/src/voice.ts"
import { NoteKey, WakingFeeling, WAKING_FEELINGS } from "../../domain/src/notes.ts"
import { isJournalErrorCode, type JournalErrorCode } from "./errors.ts"

export const PROTOCOL = 5
export const DREAM_PAGE_SIZE = 24
const Protocol = Schema.Literal(PROTOCOL)
const Positive = Schema.Int.check(Schema.isGreaterThan(0))
const Header = { protocol: Protocol, generation: Positive, id: Positive }
const OperationId = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, 64)))
const RecordingId = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, DREAM_LIMITS.idMaxLength)))
const NonNegative = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))
export const DreamTime = Schema.Struct({ id: RecordingId, createdAt: NonNegative })
export const PatternSnapshot = Schema.Struct({
  dreams: Schema.Array(DreamSchema), records: Schema.Array(TrainingRecord), revision: Positive, generation: Positive
})
export type PatternSnapshot = typeof PatternSnapshot.Type
export const Chronology = Schema.Struct({ rows: Schema.Array(DreamTime), total: NonNegative })
export type Chronology = typeof Chronology.Type
const VoiceText = Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.textMaxLength)))
const VoiceTag = Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.tagMaxLength)))
const VoiceTags = Schema.Array(VoiceTag).pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.maxTags)))
const VoiceMime = Schema.declare(
  (value): value is string => typeof value === "string" && value.startsWith("audio/") && value.length <= 128,
)

/** One stored note draft: the slot it belongs to, its words, and the stamp it began on. */
export const NoteDraftRow = Schema.Struct({
  key: NoteKey,
  // Allow a paste to survive a restart while the writer shortens it to the saved note limit.
  text: Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.textMaxLength))),
  feelings: Schema.Array(WakingFeeling).pipe(Schema.check(Schema.isMaxLength(WAKING_FEELINGS.length))),
  // The stamp exactly as the section froze it, whatever fields its rule carries.
  // It is read back by the section's own schema, never by this one.
  base: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
})
export type NoteDraftRow = typeof NoteDraftRow.Type

/** What a draft write carries; the key travels beside it and is kept inside the sealed payload. */
export const NoteDraft = Schema.Struct({
  text: NoteDraftRow.fields.text,
  feelings: NoteDraftRow.fields.feelings,
  base: NoteDraftRow.fields.base,
})
export type NoteDraft = typeof NoteDraft.Type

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
  Schema.Struct({ ...Header, type: Schema.Literal("probe"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("patterns"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("times"), ownerId: OwnerIdSchema, page: Schema.optionalKey(NonNegative) }),
  Schema.Struct({
    ...Header, type: Schema.Literal("list"), ownerId: OwnerIdSchema,
    ids: Schema.optionalKey(Schema.Array(RecordingId).check(Schema.isBetweenLength(1, DREAM_PAGE_SIZE))),
  }),
  Schema.Struct({ ...Header, type: Schema.Literal("save"), ownerId: OwnerIdSchema, input: SaveInputSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("lookup"), ownerId: OwnerIdSchema, operationId: OperationId }),
  Schema.Struct({ ...Header, type: Schema.Literal("close") }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-begin"), ownerId: OwnerIdSchema, start: VoiceStartSchema }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("voice-append"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    sequence: NonNegative,
    data: Schema.instanceOf(Uint8Array),
    durationMs: NonNegative,
  }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("voice-update"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    patch: VoicePatchSchema,
    expectedRevision: NonNegative,
  }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-keep"), ownerId: OwnerIdSchema, recordingId: RecordingId, expectedRevision: NonNegative, playableMs: Schema.optionalKey(NonNegative) }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-removal"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-clock"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-list"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-get"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({ ...Header, type: Schema.Literal("voice-audio"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({
    ...Header,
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
  Schema.Struct({ ...Header, type: Schema.Literal("voice-discard"), ownerId: OwnerIdSchema, recordingId: RecordingId, expectedRevision: NonNegative }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-state"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-receive"), ownerId: OwnerIdSchema, page: ChangePage }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-ack"), ownerId: OwnerIdSchema, operation: SyncOperation, record: SyncRecord }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("replica-download"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    step: DownloadStep,
  }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-evict"), ownerId: OwnerIdSchema, recordingId: RecordingId }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("replica-resolve"),
    ownerId: OwnerIdSchema,
    recordingId: RecordingId,
    version: NonNegative,
    value: SyncValue,
  }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-approval"), ownerId: OwnerIdSchema, shown: ApprovalDecision, useCurrent: Schema.Boolean }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-trash-list"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-trash"), ownerId: OwnerIdSchema, recordingId: RecordingId, action: TrashAction }),
  Schema.Struct({ ...Header, type: Schema.Literal("replica-settings"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("clear-preview"), ownerId: OwnerIdSchema }),
  Schema.Struct({ ...Header, type: Schema.Literal("clear"), ownerId: OwnerIdSchema, token: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ ...Header, type: Schema.Literal("training-state"), ownerId: OwnerIdSchema }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("training-write"),
    ownerId: OwnerIdSchema,
    items: Schema.Array(TrainingItem),
    resolve: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("training-receive"),
    ownerId: OwnerIdSchema,
    records: Schema.Array(TrainingRecord),
    operationId: Schema.optionalKey(OperationId),
  }),
  Schema.Struct({ ...Header, type: Schema.Literal("draft-list"), ownerId: OwnerIdSchema, dreamId: RecordingId }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("draft-put"),
    ownerId: OwnerIdSchema,
    dreamId: RecordingId,
    key: NoteKey,
    draft: NoteDraft,
  }),
  Schema.Struct({
    ...Header,
    type: Schema.Literal("draft-clear"),
    ownerId: OwnerIdSchema,
    dreamId: RecordingId,
    key: NoteKey,
  }),
])

export type JournalRequest = typeof JournalRequestSchema.Type
type WithoutHeader<T> = T extends unknown ? Omit<T, keyof typeof Header> : never
export type JournalCommand = WithoutHeader<JournalRequest>

const Result = {
  probe: Schema.Undefined,
  close: Schema.Null,
  list: Schema.Array(DreamSchema),
  times: Chronology,
  patterns: PatternSnapshot,
  save: DreamSchema,
  lookup: Schema.NullOr(DreamSchema),
  "voice-begin": VoiceItem,
  "voice-append": VoiceItem,
  "voice-update": VoiceItem,
  "voice-keep": VoiceItem,
  "voice-removal": Schema.Struct({ removed: Schema.Boolean, operationId: Schema.NullOr(Schema.String), cleanup: Schema.Boolean }),
  "voice-clock": Schema.Struct({ now: Schema.Number, uncertain: Schema.Boolean }),
  "voice-list": Schema.Array(VoiceItem),
  "voice-get": Schema.NullOr(VoiceItem),
  "voice-audio": Schema.Struct({ mime: VoiceMime, data: Schema.instanceOf(Uint8Array), chunks: NonNegative }),
  "voice-confirm": DreamSchema,
  "voice-discard": Schema.Undefined,
  "replica-state": ReplicaState,
  "replica-receive": Schema.Undefined,
  "replica-ack": Schema.Undefined,
  "replica-download": NonNegative,
  "replica-evict": Schema.Undefined,
  "replica-resolve": Schema.Undefined,
  "replica-approval": Schema.Undefined,
  "replica-trash-list": Schema.Array(TrashItem),
  "replica-trash": Schema.Undefined,
  "replica-settings": PolicyState,
  "clear-preview": Schema.Struct({ token: Digest, pending: NonNegative, wipes: NonNegative, drafts: NonNegative }),
  clear: Schema.Undefined,
  "training-state": Schema.Struct({ records: Schema.Array(TrainingRecord), pending: Schema.Array(TrainingEdit) }),
  "training-write": Schema.Undefined,
  "training-receive": Schema.Boolean,
  "draft-list": Schema.Array(NoteDraftRow),
  "draft-put": Schema.Undefined,
  "draft-clear": Schema.Undefined,
} satisfies Record<JournalCommand["type"], Schema.Top>

const Reply = {
  ...Header, type: Schema.Literal("reply"), command: Schema.String,
  ownerId: Schema.NullOr(OwnerIdSchema), receipt: Schema.NullOr(OperationId),
}
export const JournalResponseSchema = Schema.Union([
  Schema.Struct({ protocol: Protocol, type: Schema.Literal("ready"), generation: Positive }),
  Schema.Struct({ protocol: Protocol, type: Schema.Literals(["busy", "failed"]) }),
  Schema.Struct({ ...Reply, ok: Schema.Literal(true), revision: Schema.NullOr(NonNegative), result: Schema.Unknown }),
  Schema.Struct({ ...Reply, ok: Schema.Literal(false), revision: Schema.Null, code: Schema.declare(isJournalErrorCode) })
])
export type JournalResponse = typeof JournalResponseSchema.Type
type Reply = Extract<JournalResponse, { type: "reply" }>

// A worker request ID only identifies an in-flight call. The operation ID is
// the durable receipt key, unchanged when a new worker looks up an old save.
function receipt(request: JournalRequest) {
  if (request.type === "save") return request.input.operationId
  if (request.type === "replica-ack") return request.operation.operationId
  return "operationId" in request ? request.operationId ?? null : null
}

const hasRevision = Schema.is(Schema.Struct({ revision: NonNegative }))
const revision = (result: unknown) => hasRevision(result) ? result.revision : null

export function reply(request: JournalRequest, outcome: { ok: true; result: unknown } | { ok: false; code: JournalErrorCode }): Reply {
  const header = {
    protocol: PROTOCOL, type: "reply", command: request.type, id: request.id, generation: request.generation,
    ownerId: request.type === "close" ? null : request.ownerId, receipt: receipt(request)
  } as const
  return outcome.ok
    ? { ...header, ...outcome, revision: revision(outcome.result) }
    : { ...header, ...outcome, revision: null }
}

/** Checked on both sides before transferring bytes or resolving a promise. */
export function matches(request: JournalRequest, response: Reply): boolean {
  if (response.protocol !== PROTOCOL || response.id !== request.id || response.command !== request.type ||
      response.generation !== request.generation || response.receipt !== receipt(request) ||
      response.ownerId !== (request.type === "close" ? null : request.ownerId)) return false
  if (!response.ok) return true
  const result = response.result
  if (!Schema.is(Result[request.type])(result) || response.revision !== revision(result)) return false
  if (request.type === "times" && request.page !== undefined) {
    return Schema.is(Chronology)(result) && result.rows.length <= DREAM_PAGE_SIZE
  }
  if (request.type === "patterns") {
    return Schema.is(PatternSnapshot)(result) && result.revision === request.id && result.generation === request.generation
  }
  if (request.type === "list" && request.ids) {
    const requested = new Set(request.ids)
    return Array.isArray(result) && result.every(row => requested.delete(row.id))
  }
  if (request.type === "save" || request.type === "voice-confirm") {
    const input = request.type === "save" ? request.input : request
    const expected = prepareEntry(input) ?? (request.type === "voice-confirm" && request.approval ? { text: "", tags: [] } : null)
    return !!expected && Schema.is(DreamSchema)(result) &&
      result.id === (request.type === "save" ? request.input.id : request.recordingId) &&
      result.revision === (request.type === "save" ? request.input.baseRevision + 1 : 1) &&
      result.text === expected.text && JSON.stringify(result.tags) === JSON.stringify(expected.tags)
  }
  if (request.type === "voice-begin" || request.type === "voice-append" || request.type === "voice-update" ||
      request.type === "voice-keep" || (request.type === "voice-get" && result !== null)) {
    if (!Schema.is(VoiceItem)(result) || !response.revision ||
        result.id !== (request.type === "voice-begin" ? request.start.id : request.recordingId)) return false
    if (request.type === "voice-keep") return result.state === "kept" && response.revision === request.expectedRevision + 1
    if (request.type === "voice-append") return result.chunks > request.sequence
  }
  return true
}
