/**
 * Database worker: the only writer of the on-device journal.
 *
 * It takes an exclusive Web Lock for the OPFS-backed Turso database, migrates,
 * advances the ownership generation, then answers one request at a time. The
 * page talks to it through the `journal` facade in index.ts.
 */
import { connect, type Database } from "@tursodatabase/database-wasm"
import { Cause, Context, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect"
import { prepareEntry, SaveInputSchema, type Dream } from "../../domain/src/dream.ts"
import { JournalError } from "./errors.ts"
import { JournalRequestSchema, type JournalRequest, type JournalResponse } from "./protocol.ts"
import * as store from "./store.ts"

const WRITER_LOCK = "somna-journal-writer"

interface WriterLock {
  release: () => void
}

interface Opened {
  db: Database
  /** Ownership generation fenced into every write. */
  epoch: number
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
    readonly probe: Effect.Effect<void, JournalError>
    readonly list: (ownerId: string) => Effect.Effect<Dream[], JournalError>
    readonly save: (ownerId: string, input: typeof SaveInputSchema.Type) => Effect.Effect<Dream, JournalError>
    readonly lookup: (ownerId: string, operationId: string) => Effect.Effect<Dream | null, JournalError>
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

      return JournalStore.of({
        probe: attempt(() => store.probe(db, epoch)),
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
      })
    }),
  )
}

const scope: WorkerScope = globalThis as unknown as WorkerScope

interface WorkerScope {
  postMessage(message: JournalResponse): void
  onmessage: ((event: MessageEvent<unknown>) => void) | null
  close(): void
}

let runtime: Runtime | null = null

const perform = (request: Exclude<JournalRequest, { type: "close" }>): Effect.Effect<unknown, JournalError, JournalStore> =>
  Effect.gen(function* () {
    const journal = yield* JournalStore
    switch (request.type) {
      case "probe":
        return yield* journal.probe
      case "list":
        return yield* journal.list(request.ownerId)
      case "save":
        return yield* journal.save(request.ownerId, request.input)
      case "lookup":
        return yield* journal.lookup(request.ownerId, request.operationId)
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
  if (exit._tag === "Success") scope.postMessage({ id: raw.id, ok: true, result: exit.value })
  else scope.postMessage({ id: raw.id, ok: false, code: failureCode(exit) })
}

let queue: Promise<void> = boot()
scope.onmessage = (event) => {
  queue = queue.then(() => handle(event.data)).catch(() => undefined)
}
