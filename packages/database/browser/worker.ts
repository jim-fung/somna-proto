/**
 * Database worker: the only writer of the on-device journal.
 *
 * It takes an exclusive Web Lock for the OPFS-backed Turso database, migrates,
 * advances the ownership generation, then answers one request at a time. The
 * page talks to it through the `journal` and `voice` facades.
 *
 * Recordings are stored as ciphertext only. Their keys live in IndexedDB here,
 * so the page never holds one and a removed key cannot be recovered.
 */
import { connect, type Database } from "@tursodatabase/database-wasm"
import { Cause, Context, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect"
import { prepareEntry, SaveInputSchema, type Dream } from "../../domain/src/dream.ts"
import type { ApprovalDecision, ChangePage, DownloadStep, ReplicaState, SyncOperation, SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import type { PolicyState, TrashAction, TrashItem } from "../../domain/src/retention.ts"
import type { TrainingEdit, TrainingItem, TrainingRecord } from "../../domain/src/training.ts"
import type { VoiceApproval, VoiceItem, VoicePatch, VoiceStart } from "../../domain/src/voice.ts"
import { JournalError } from "./errors.ts"
import { clockUncertain, retentionNow } from "./retentionClock.ts"
import { checkpointContent, isUnlocked, unlockContent } from "./content.ts"
import { JournalRequestSchema, JournalResponseSchema, PROTOCOL, VoicePatchSchema, matches, reply, type Chronology, type JournalRequest, type JournalResponse, type NoteDraft, type NoteDraftRow } from "./protocol.ts"
import * as drafts from "./draftStore.ts"
import * as replica from "./replicaStore.ts"
import * as store from "./store.ts"
import * as training from "./trainingStore.ts"
import * as voice from "./voiceStore.ts"
import { openVoiceKeys, type VoiceKeys } from "./voiceKeys.ts"

const WRITER_LOCK = "somna-journal-writer"

interface WriterLock {
  release: () => void
}

interface Opened {
  db: Database
  /** Ownership generation fenced into every write. */
  epoch: number
  marker: string
}

type JournalVoid = Effect.Effect<void, JournalError>
type Attempt<A> = Effect.Effect<A, JournalError>

interface VoiceApi {
  readonly removal: (ownerId: string, id: string) => Attempt<{ removed: boolean; operationId: string | null; cleanup: boolean }>
  readonly begin: (ownerId: string, start: VoiceStart) => Attempt<VoiceItem>
  readonly append: (ownerId: string, id: string, sequence: number, data: Uint8Array<ArrayBuffer>, durationMs: number) => Attempt<VoiceItem>
  readonly update: (ownerId: string, id: string, patch: VoicePatch, expectedRevision: number) => Attempt<VoiceItem>
  readonly keep: (ownerId: string, id: string, expectedRevision: number, playableMs?: number) => Attempt<VoiceItem>
  readonly list: (ownerId: string) => Attempt<VoiceItem[]>
  readonly get: (ownerId: string, id: string) => Attempt<VoiceItem | null>
  readonly audio: (ownerId: string, id: string) => Attempt<{ mime: string; data: Uint8Array<ArrayBuffer> }>
  readonly confirm: (
    ownerId: string,
    id: string,
    expectedRevision: number,
    operationId: string,
    text: string,
    tags: ReadonlyArray<string>,
    approval: VoiceApproval | undefined,
    moveToTrash: boolean,
  ) => Attempt<Dream>
  readonly discard: (ownerId: string, id: string, expectedRevision: number) => JournalVoid
}

interface ReplicaApi {
  readonly state: (ownerId: string) => Attempt<ReplicaState>
  readonly receive: (ownerId: string, page: ChangePage) => JournalVoid
  readonly ack: (ownerId: string, operation: SyncOperation, record: SyncRecord) => JournalVoid
  readonly download: (ownerId: string, id: string, step: DownloadStep) => Attempt<number>
  readonly evict: (ownerId: string, id: string) => JournalVoid
  readonly decideApproval: (ownerId: string, shown: ApprovalDecision, useCurrent: boolean) => JournalVoid
  readonly resolve: (ownerId: string, id: string, version: number, value: SyncValue) => JournalVoid
  readonly trashList: (ownerId: string) => Attempt<ReadonlyArray<TrashItem>>
  readonly trash: (ownerId: string, id: string, action: TrashAction) => JournalVoid
  readonly settings: (ownerId: string) => Attempt<PolicyState>
}

interface TrainingApi {
  readonly state: (ownerId: string) => Attempt<{ records: ReadonlyArray<TrainingRecord>; pending: ReadonlyArray<TrainingEdit> }>
  readonly write: (ownerId: string, items: ReadonlyArray<TrainingItem>, resolve: boolean) => JournalVoid
  readonly receive: (ownerId: string, records: ReadonlyArray<TrainingRecord>, operationId: string | undefined) => Attempt<boolean>
}

/** Unsaved note drafts of the explore sections. Local only, never queued or sent. */
interface DraftApi {
  readonly list: (ownerId: string, dreamId: string) => Attempt<ReadonlyArray<NoteDraftRow>>
  readonly put: (ownerId: string, dreamId: string, key: string, draft: NoteDraft) => JournalVoid
  readonly clear: (ownerId: string, dreamId: string, key: string) => JournalVoid
}

type Runtime = ManagedRuntime.ManagedRuntime<JournalStore, JournalError>

/** Resolves null when another tab or window is the writer. Holds the lock until release. */
function takeWriterLock(): Promise<WriterLock | null> {
  const locks = navigator.locks as LockManager | undefined
  if (!locks) return Promise.reject(new JournalError("unavailable"))
  return new Promise<WriterLock | null>((resolve, reject) => {
    locks
      .request(WRITER_LOCK, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null)
          return Promise.resolve()
        }
        return new Promise<void>((release) => resolve({ release }))
      })
      .catch(reject)
  })
}

async function connectLocal(): Promise<Database> {
  const db = await connect(store.DB_FILE)
  try {
    if (db.memory) throw new JournalError("unavailable")
    await db.exec("PRAGMA journal_mode = WAL")
    await db.exec("PRAGMA synchronous = FULL")
    return db
  } catch (cause) {
    await db.close().catch(() => undefined)
    throw cause
  }
}

/** Keep the same Web Lock and generation across both independent connections. */
async function open(): Promise<Opened> {
  const writer = await connectLocal()
  let epoch: number, marker: string
  try {
    await store.migrate(writer)
    await checkpointContent(writer)
    epoch = await store.claimWriter(writer)
    marker = await store.writeProbe(writer, epoch)
  } finally {
    await writer.close()
  }
  const db = await connectLocal()
  try {
    await store.verifyProbe(db, epoch, marker)
    return { db, epoch, marker }
  } catch (cause) {
    await db.close().catch(() => undefined)
    throw cause
  }
}

const attempt = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: store.toJournalError })

class JournalStore extends Context.Service<
  JournalStore,
  {
    readonly generation: number
    readonly checkOwner: JournalVoid
    readonly probe: JournalVoid
    readonly unlock: (ownerId: string) => JournalVoid
    readonly patterns: (ownerId: string) => Attempt<{ dreams: Dream[], records: ReadonlyArray<TrainingRecord> }>
    readonly list: (ownerId: string, ids?: readonly string[]) => Attempt<Dream[]>
    readonly times: (ownerId: string, page?: number) => Attempt<Chronology>
    readonly save: (ownerId: string, input: typeof SaveInputSchema.Type) => Attempt<Dream>
    readonly lookup: (ownerId: string, operationId: string) => Attempt<Dream | null>
    readonly clearPreview: (ownerId: string) => Attempt<store.ClearPreview>
    readonly clear: (ownerId: string, token?: string) => JournalVoid
    readonly voice: VoiceApi
    readonly replica: ReplicaApi
    readonly training: TrainingApi
    readonly drafts: DraftApi
  }
>()("somna/database-browser/JournalStore") {
  static readonly layer = Layer.effect(
    JournalStore,
    Effect.gen(function* () {
      // Released last: the database is closed while this worker still owns it.
      yield* Effect.acquireRelease(
        attempt(() => takeWriterLock()).pipe(
          Effect.flatMap((held) => (held === null ? Effect.fail(new JournalError("busy")) : Effect.succeed(held))),
        ),
        (held: WriterLock) => Effect.sync(() => held.release()),
      )
      const { db, epoch, marker } = yield* Effect.acquireRelease(
        attempt(() => open()),
        (opened: Opened) => attempt(() => opened.db.close()).pipe(Effect.ignore),
      )
      // Without a key store the journal still works; recordings report unavailable.
      const keys: VoiceKeys | null = yield* attempt(() => openVoiceKeys()).pipe(Effect.catch(() => Effect.succeed(null)))
      if (keys !== null) {
        yield* attempt(() => voice.reconcileKeys(db, keys)).pipe(Effect.catch(() => Effect.void))
      }
      const withKeys = <A>(work: (keys: VoiceKeys) => Promise<A>): Attempt<A> =>
        keys === null ? Effect.fail(new JournalError("unavailable")) : attempt(() => work(keys))

      const guarded = <A>(work: (tx: store.Tx) => Promise<A>) => attempt(() => store.guarded(db, epoch, work))
      return JournalStore.of({
        generation: epoch,
        checkOwner: attempt(() => store.assertOwner(db, epoch)),
        probe: attempt(() => store.verifyProbe(db, epoch, marker)),
        unlock: (ownerId) => isUnlocked(ownerId) ? Effect.void : guarded(tx => unlockContent(tx, ownerId)),
        // One guarded transaction for all numerators, source rows and tag identities.
        patterns: ownerId => guarded(async tx => {
          const dreams = await store.list(tx, ownerId)
          const { records } = await training.state(tx, ownerId)
          return { dreams, records }
        }),
        list: Effect.fn("JournalStore.list")((ownerId: string, ids?: readonly string[]) => guarded(tx => store.list(tx, ownerId, ids))),
        times: Effect.fn("JournalStore.times")((ownerId: string, page?: number) => guarded(tx => store.times(tx, ownerId, page))),
        save: Effect.fn("JournalStore.save")((ownerId: string, input: typeof SaveInputSchema.Type) => {
          const prepared = prepareEntry(input)
          if (prepared === null) return Effect.fail(new JournalError("invalid"))
          const entry = { ...input, ...prepared }
          return attempt(() => store.save(db, epoch, ownerId, entry))
        }),
        lookup: Effect.fn("JournalStore.lookup")((ownerId: string, operationId: string) =>
          guarded(tx => store.lookup(tx, ownerId, operationId)),
        ),
        clearPreview: (ownerId) => attempt(() => store.clearPreview(db, ownerId)),
        clear: (ownerId, token) => withKeys((keys) => store.clearOwner(db, epoch, keys, ownerId, token)).pipe(Effect.asVoid),
        voice: {
          // A receipt proves the SQL commit, including a move to trash. Only
          // check the associated key after proving the audio is no longer live.
          removal: (ownerId, id) => guarded(async tx => {
            const live = await tx.get("SELECT 1 FROM recordings WHERE owner_id = ? AND id = ?", ownerId, id)
            if (live) return { removed: false, operationId: null, cleanup: false }
            const receipt = await tx.get(
              "SELECT operation_id FROM voice_receipts WHERE owner_id = ? AND recording_id = ? ORDER BY confirmed_at DESC LIMIT 1", ownerId, id)
            const cleanup = !keys || !await voice.finishRemoval(keys, ownerId, id).then(() => true, () => false)
            return { removed: true, operationId: receipt?.operation_id ?? null, cleanup }
          }),
          begin: (ownerId, start) => withKeys((keys) => voice.begin(db, epoch, keys, ownerId, start)),
          append: (ownerId, id, sequence, data, durationMs) => withKeys((keys) => voice.append(db, epoch, keys, ownerId, id, sequence, data, durationMs)),
          update: (ownerId, id, patch, expectedRevision) => attempt(() => voice.update(db, epoch, ownerId, id, patch, expectedRevision)),
          keep: (ownerId, id, expectedRevision, playableMs) =>
            withKeys(keys => voice.keep(db, epoch, keys, ownerId, id, expectedRevision, playableMs)),
          list: (ownerId) => guarded(tx => voice.list(tx, ownerId)),
          get: (ownerId, id) => guarded(tx => voice.get(tx, ownerId, id)),
          audio: (ownerId, id) => withKeys((keys) => voice.audio(db, keys, ownerId, id)),
          confirm: (ownerId, id, expectedRevision, operationId, text, tags, approval, moveToTrash) =>
            withKeys((keys) => voice.confirm(db, epoch, keys, ownerId, id, expectedRevision, operationId, text, tags, approval, moveToTrash)),
          discard: (ownerId, id, expectedRevision) => withKeys((keys) => voice.discard(db, epoch, keys, ownerId, id, expectedRevision)).pipe(Effect.asVoid),
        },
        replica: {
          state: (ownerId) => attempt(() => replica.state(db, epoch, ownerId, keys)),
          receive: (ownerId, page) => withKeys((keys) => replica.receive(db, epoch, keys, ownerId, page)).pipe(Effect.asVoid),
          ack: (ownerId, operation, record) => withKeys((keys) => replica.ack(db, epoch, keys, ownerId, operation, record)).pipe(Effect.asVoid),
          download: (ownerId, id, step) => withKeys((keys) => replica.download(db, epoch, keys, ownerId, id, step)),
          evict: (ownerId, id) => withKeys((keys) => replica.evict(db, epoch, keys, ownerId, id)).pipe(Effect.asVoid),
          decideApproval: (ownerId, shown, useCurrent) => attempt(() => replica.decideApproval(db, epoch, ownerId, shown, useCurrent)),
          resolve: (ownerId, id, version, value) => withKeys((keys) => replica.resolve(db, epoch, keys, ownerId, id, version, value)).pipe(Effect.asVoid),
          trashList: (ownerId) => attempt(() => replica.trashList(db, epoch, ownerId)),
          trash: (ownerId, id, action) => attempt(() => replica.trash(db, epoch, ownerId, id, action)).pipe(Effect.asVoid),
          settings: (ownerId) => attempt(() => replica.settings(db, ownerId)),
        },
        training: {
          state: (ownerId) => attempt(() => training.state(db, ownerId)),
          write: (ownerId, items, resolve) => attempt(() => training.write(db, epoch, ownerId, items, resolve)).pipe(Effect.asVoid),
          receive: (ownerId, records, operationId) => attempt(() => training.receive(db, epoch, ownerId, records, operationId)),
        },
        drafts: {
          list: (ownerId, dreamId) => attempt(() => drafts.list(db, ownerId, dreamId)),
          put: (ownerId, dreamId, key, draft) => attempt(() => drafts.put(db, epoch, ownerId, dreamId, key, draft)).pipe(Effect.asVoid),
          clear: (ownerId, dreamId, key) => attempt(() => drafts.clear(db, epoch, ownerId, dreamId, key)).pipe(Effect.asVoid),
        },
      })
    }),
  )
}

const scope: WorkerScope = globalThis as unknown as WorkerScope

interface WorkerScope {
  postMessage(message: JournalResponse, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  close(): void
}

let runtime: Runtime | null = null
let generation = 0

/** The validated patch as the store takes it: plain arrays, only the keys that were sent. */
const toPatch = (patch: typeof VoicePatchSchema.Type): VoicePatch => ({
  ...(patch.review === undefined ? {} : { review: patch.review }),
  ...(patch.playableMs === undefined ? {} : { playableMs: patch.playableMs }),
  ...(patch.durationMs === undefined ? {} : { durationMs: patch.durationMs }),
  ...(patch.interrupted === undefined ? {} : { interrupted: patch.interrupted }),
  ...(patch.tags === undefined ? {} : { tags: [...patch.tags] }),
  ...(patch.notes === undefined ? {} : { notes: patch.notes }),
  ...(patch.transcript === undefined ? {} : { transcript: patch.transcript }),
  ...(patch.tone === undefined ? {} : { tone: patch.tone }),
  ...(patch.toneApproved === undefined ? {} : { toneApproved: patch.toneApproved }),
  ...(patch.analysisUntil === undefined ? {} : { analysisUntil: patch.analysisUntil }),
})

const perform = (request: Exclude<JournalRequest, { type: "close" }>): Effect.Effect<unknown, JournalError, JournalStore> =>
  Effect.gen(function* () {
    const journal = yield* JournalStore
    if (request.type !== "clear") yield* journal.unlock(request.ownerId)
    switch (request.type) {
      case "probe":
        return yield* journal.probe
      case "list":
        return yield* journal.list(request.ownerId, request.ids)
      case "patterns":
        return { ...(yield* journal.patterns(request.ownerId)), revision: request.id, generation: request.generation }
      case "times":
        return yield* journal.times(request.ownerId, request.page)
      case "save":
        return yield* journal.save(request.ownerId, request.input)
      case "lookup":
        return yield* journal.lookup(request.ownerId, request.operationId)
      case "clear-preview":
        return yield* journal.clearPreview(request.ownerId)
      case "clear":
        return yield* journal.clear(request.ownerId, request.token)
      case "voice-begin":
        return yield* journal.voice.begin(request.ownerId, { ...request.start, tags: [...request.start.tags] })
      case "voice-append":
        return yield* journal.voice.append(request.ownerId, request.recordingId, request.sequence, request.data, request.durationMs)
      case "voice-update":
        return yield* journal.voice.update(request.ownerId, request.recordingId, toPatch(request.patch), request.expectedRevision)
      case "voice-keep":
        return yield* journal.voice.keep(request.ownerId, request.recordingId, request.expectedRevision, request.playableMs)
      case "voice-removal":
        return yield* journal.voice.removal(request.ownerId, request.recordingId)
      case "voice-clock":
        return { now: retentionNow(), uncertain: clockUncertain() }
      case "voice-list":
        return yield* journal.voice.list(request.ownerId)
      case "voice-get":
        return yield* journal.voice.get(request.ownerId, request.recordingId)
      case "voice-audio":
        return yield* journal.voice.audio(request.ownerId, request.recordingId)
      case "voice-confirm":
        return yield* journal.voice.confirm(
          request.ownerId,
          request.recordingId,
          request.expectedRevision,
          request.operationId,
          request.text,
          request.tags,
          request.approval,
          request.moveToTrash === true,
        )
      case "voice-discard":
        return yield* journal.voice.discard(request.ownerId, request.recordingId, request.expectedRevision)
      case "replica-state":
        return yield* journal.replica.state(request.ownerId)
      case "replica-receive":
        return yield* journal.replica.receive(request.ownerId, request.page)
      case "replica-ack":
        return yield* journal.replica.ack(request.ownerId, request.operation, request.record)
      case "replica-download":
        return yield* journal.replica.download(request.ownerId, request.recordingId, request.step)
      case "replica-evict":
        return yield* journal.replica.evict(request.ownerId, request.recordingId)
      case "replica-approval":
        return yield* journal.replica.decideApproval(request.ownerId, request.shown, request.useCurrent)
      case "replica-resolve":
        return yield* journal.replica.resolve(request.ownerId, request.recordingId, request.version, request.value)
      case "replica-trash-list":
        return yield* journal.replica.trashList(request.ownerId)
      case "replica-trash":
        return yield* journal.replica.trash(request.ownerId, request.recordingId, request.action)
      case "replica-settings":
        return yield* journal.replica.settings(request.ownerId)
      case "training-state":
        return yield* journal.training.state(request.ownerId)
      case "training-write":
        return yield* journal.training.write(request.ownerId, request.items, request.resolve === true)
      case "training-receive":
        return yield* journal.training.receive(request.ownerId, request.records, request.operationId)
      case "draft-list":
        return yield* journal.drafts.list(request.ownerId, request.dreamId)
      case "draft-put":
        return yield* journal.drafts.put(request.ownerId, request.dreamId, request.key, request.draft)
      case "draft-clear":
        return yield* journal.drafts.clear(request.ownerId, request.dreamId, request.key)
    }
  })

const failureCode = (exit: Exit.Failure<unknown, unknown>): JournalError["code"] => {
  const error: unknown = Cause.squash(exit.cause)
  return error instanceof JournalError ? error.code : "storage"
}

async function boot(): Promise<void> {
  const candidate: Runtime = ManagedRuntime.make(JournalStore.layer)
  const exit = await candidate.runPromiseExit(JournalStore)
  if (exit._tag === "Success") {
    runtime = candidate
    generation = exit.value.generation
    scope.postMessage({ protocol: PROTOCOL, type: "ready", generation })
    return
  }
  await candidate.dispose().catch(() => undefined)
  scope.postMessage({ protocol: PROTOCOL, type: failureCode(exit) === "busy" ? "busy" : "failed" })
}

function respond(request: JournalRequest, message: JournalResponse) {
  if (!Schema.is(JournalResponseSchema)(message) || message.type !== "reply" || !matches(request, message)) {
    scope.postMessage(reply(request, { ok: false, code: "invalid" }))
    return
  }
  scope.postMessage(message, message.ok ? transferOf(request, message.result) : [])
}

/** Audio comes back as one buffer the page takes over without a copy. */
const transferOf = (request: JournalRequest, result: unknown): Transferable[] => {
  if (request.type !== "voice-audio" || typeof result !== "object" || result === null) return []
  const buffer = (result as { data: Uint8Array }).data.buffer
  return buffer instanceof ArrayBuffer ? [buffer] : []
}

async function handle(raw: unknown): Promise<void> {
  const current = runtime
  if (!current || !Schema.is(JournalRequestSchema)(raw) || raw.generation !== generation) {
    scope.postMessage({ protocol: PROTOCOL, type: "failed" })
    return
  }
  if (raw.type === "close") {
    runtime = null
    await current.dispose()
    respond(raw, reply(raw, { ok: true, result: null }))
    scope.close()
    return
  }
  const exit = await current.runPromiseExit(Effect.gen(function* () {
    const journal = yield* JournalStore
    yield* journal.checkOwner
    const result = yield* perform(raw)
    yield* journal.checkOwner
    return result
  }))
  respond(raw, reply(raw, exit._tag === "Success" ? { ok: true, result: exit.value } : { ok: false, code: failureCode(exit) }))
}

let queue: Promise<void> = boot()
scope.onmessage = (event) => {
  queue = queue.then(() => handle(event.data)).catch(() => scope.postMessage({ protocol: PROTOCOL, type: "failed" }))
}
