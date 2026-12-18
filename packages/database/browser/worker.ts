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
import type { ChangePage, ReplicaState, SyncOperation, SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import type { PolicyState, TrashAction, TrashItem } from "../../domain/src/retention.ts"
import type { TrainingEdit, TrainingItem, TrainingRecord } from "../../domain/src/training.ts"
import type { VoiceApproval, VoiceItem, VoicePatch, VoiceStart } from "../../domain/src/voice.ts"
import { JournalError } from "./errors.ts"
import { checkpointContent, unlockContent } from "./content.ts"
import { JournalRequestSchema, VoicePatchSchema, type JournalRequest, type JournalResponse } from "./protocol.ts"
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
}

type JournalVoid = Effect.Effect<void, JournalError>
type Attempt<A> = Effect.Effect<A, JournalError>

interface VoiceApi {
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
  readonly download: (ownerId: string, id: string, data: Uint8Array<ArrayBuffer>) => JournalVoid
  readonly evict: (ownerId: string, id: string) => JournalVoid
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

async function open(): Promise<Opened> {
  const db = await connect(store.DB_FILE)
  try {
    if (db.memory) throw new JournalError("unavailable")
    await db.exec("PRAGMA journal_mode = WAL")
    await db.exec("PRAGMA synchronous = FULL")
    await store.migrate(db)
    await checkpointContent(db)
    return { db, epoch: await store.claimWriter(db) }
  } catch (cause) {
    await db.close().catch(() => undefined)
    throw cause
  }
}

const attempt = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: store.toJournalError })

class JournalStore extends Context.Service<
  JournalStore,
  {
    readonly probe: JournalVoid
    readonly unlock: (ownerId: string) => JournalVoid
    readonly list: (ownerId: string) => Attempt<Dream[]>
    readonly save: (ownerId: string, input: typeof SaveInputSchema.Type) => Attempt<Dream>
    readonly lookup: (ownerId: string, operationId: string) => Attempt<Dream | null>
    readonly clearPreview: (ownerId: string) => Attempt<store.ClearPreview>
    readonly clear: (ownerId: string, token?: string) => JournalVoid
    readonly voice: VoiceApi
    readonly replica: ReplicaApi
    readonly training: TrainingApi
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
      const { db, epoch } = yield* Effect.acquireRelease(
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

      return JournalStore.of({
        probe: attempt(() => store.probe(db, epoch)),
        unlock: (ownerId) => attempt(() => unlockContent(db, ownerId)),
        list: Effect.fn("JournalStore.list")((ownerId: string) => attempt(() => store.list(db, ownerId))),
        save: Effect.fn("JournalStore.save")((ownerId: string, input: typeof SaveInputSchema.Type) => {
          const prepared = prepareEntry(input)
          if (prepared === null) return Effect.fail(new JournalError("invalid"))
          const entry = { operationId: input.operationId, id: input.id, createdAt: input.createdAt, baseRevision: input.baseRevision, ...prepared }
          return attempt(() => store.save(db, epoch, ownerId, entry))
        }),
        lookup: Effect.fn("JournalStore.lookup")((ownerId: string, operationId: string) =>
          attempt(() => store.lookup(db, ownerId, operationId)),
        ),
        clearPreview: (ownerId) => attempt(() => store.clearPreview(db, ownerId)),
        clear: (ownerId, token) => withKeys((keys) => store.clearOwner(db, epoch, keys, ownerId, token)).pipe(Effect.asVoid),
        voice: {
          begin: (ownerId, start) => withKeys((keys) => voice.begin(db, epoch, keys, ownerId, start)),
          append: (ownerId, id, sequence, data, durationMs) => withKeys((keys) => voice.append(db, epoch, keys, ownerId, id, sequence, data, durationMs)),
          update: (ownerId, id, patch, expectedRevision) => attempt(() => voice.update(db, epoch, ownerId, id, patch, expectedRevision)),
          keep: (ownerId, id, expectedRevision, playableMs) =>
            withKeys(keys => voice.keep(db, epoch, keys, ownerId, id, expectedRevision, playableMs)),
          list: (ownerId) => attempt(() => voice.list(db, ownerId)),
          get: (ownerId, id) => attempt(() => voice.get(db, ownerId, id)),
          audio: (ownerId, id) => withKeys((keys) => voice.audio(db, keys, ownerId, id)),
          confirm: (ownerId, id, expectedRevision, operationId, text, tags, approval, moveToTrash) =>
            withKeys((keys) => voice.confirm(db, epoch, keys, ownerId, id, expectedRevision, operationId, text, tags, approval, moveToTrash)),
          discard: (ownerId, id, expectedRevision) => withKeys((keys) => voice.discard(db, epoch, keys, ownerId, id, expectedRevision)).pipe(Effect.asVoid),
        },
        replica: {
          state: (ownerId) => attempt(() => replica.state(db, epoch, ownerId)),
          receive: (ownerId, page) => withKeys((keys) => replica.receive(db, epoch, keys, ownerId, page)).pipe(Effect.asVoid),
          ack: (ownerId, operation, record) => withKeys((keys) => replica.ack(db, epoch, keys, ownerId, operation, record)).pipe(Effect.asVoid),
          download: (ownerId, id, data) => withKeys((keys) => replica.download(db, epoch, keys, ownerId, id, data)).pipe(Effect.asVoid),
          evict: (ownerId, id) => withKeys((keys) => replica.evict(db, epoch, keys, ownerId, id)).pipe(Effect.asVoid),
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
        return yield* journal.list(request.ownerId)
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
        return yield* journal.replica.download(request.ownerId, request.recordingId, request.data)
      case "replica-evict":
        return yield* journal.replica.evict(request.ownerId, request.recordingId)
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
    scope.postMessage({ type: "ready" })
    return
  }
  await candidate.dispose().catch(() => undefined)
  scope.postMessage({ type: failureCode(exit) === "busy" ? "busy" : "failed" })
}

async function shutdown(id: number): Promise<void> {
  const current = runtime
  runtime = null
  if (current) await current.dispose().catch(() => undefined)
  scope.postMessage({ id, ok: true, result: null })
  scope.close()
}

/** Audio comes back as one buffer the page takes over without a copy. */
const transferOf = (request: JournalRequest, result: unknown): Transferable[] => {
  if (request.type !== "voice-audio" || typeof result !== "object" || result === null) return []
  const buffer = (result as { data: Uint8Array }).data.buffer
  return buffer instanceof ArrayBuffer ? [buffer] : []
}

async function handle(raw: unknown): Promise<void> {
  if (!Schema.is(JournalRequestSchema)(raw)) {
    if (typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "number") {
      scope.postMessage({ id: (raw as { id: number }).id, ok: false, code: "invalid" })
    }
    return
  }
  if (raw.type === "close") {
    await shutdown(raw.id)
    return
  }
  const current = runtime
  if (!current) {
    scope.postMessage({ id: raw.id, ok: false, code: "unavailable" })
    return
  }
  const exit = await current.runPromiseExit(perform(raw))
  if (exit._tag === "Success") scope.postMessage({ id: raw.id, ok: true, result: exit.value }, transferOf(raw, exit.value))
  else scope.postMessage({ id: raw.id, ok: false, code: failureCode(exit) })
}

let queue: Promise<void> = boot()
scope.onmessage = (event) => {
  queue = queue.then(() => handle(event.data)).catch(() => undefined)
}
