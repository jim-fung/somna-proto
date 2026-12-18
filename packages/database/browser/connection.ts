/**
 * The page's one link to the database worker at /db-worker.js, which owns the
 * on-device Turso database. Nothing is kept here: a rejected promise means the
 * worker did not confirm the request.
 */
import { Schema } from "effect"
import { JournalError } from "./errors.ts"
import { JournalRequestSchema, JournalResponseSchema, PROTOCOL, matches, type JournalCommand, type JournalRequest } from "./protocol.ts"

const WORKER_URL = "/db-worker.js"
/** The first open also fetches and compiles the database WebAssembly. */
const OPEN_TIMEOUT_MS = 30_000
export const CALL_TIMEOUT_MS = 15_000
/** Reading a whole recording back decrypts every chunk before it is transferred. */
export const AUDIO_TIMEOUT_MS = 30_000
const CLOSE_TIMEOUT_MS = 5_000

interface Pending {
  request: JournalRequest
  resolve: (value: unknown) => void
  reject: (error: JournalError) => void
  timer: ReturnType<typeof setTimeout>
}

let connection: Connection | null = null

/** One database worker from spawn to release. */
class Connection {
  readonly ready: Promise<void>
  private readonly worker: Worker
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private generation = 0
  private settled = false
  private notify: (error?: JournalError) => void = () => undefined

  constructor() {
    this.ready = new Promise<void>((resolve, reject) => {
      this.notify = (error) => (error ? reject(error) : resolve())
    })
    this.worker = new Worker(WORKER_URL, { type: "module", name: "somna-journal" })
    this.worker.onmessage = (event: MessageEvent<unknown>) => this.onMessage(event.data)
    this.worker.onerror = () => this.abort(new JournalError("unavailable"))
    this.worker.onmessageerror = () => this.abort(new JournalError("unavailable"))
    const timer = setTimeout(() => this.abort(new JournalError("unresponsive")), OPEN_TIMEOUT_MS)
    this.ready.catch(() => undefined).finally(() => clearTimeout(timer))
  }

  send(command: JournalCommand, timeoutMs: number): Promise<unknown> {
    if (this.settled) return Promise.reject(new JournalError("closed"))
    const id = this.nextId++
    const request = { ...command, id, generation: this.generation, protocol: PROTOCOL }
    if (!Schema.is(JournalRequestSchema)(request)) return Promise.reject(new JournalError("invalid"))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.abort(new JournalError("unresponsive")), timeoutMs)
      this.pending.set(id, { request, resolve, reject, timer })
      try { this.worker.postMessage(request) }
      catch { this.abort(new JournalError("storage")) }
    })
  }

  /** Asks the worker to close the database and release the writer lock. */
  async release(): Promise<void> {
    if (!this.settled) await this.send({ type: "close" }, CLOSE_TIMEOUT_MS).catch(() => undefined)
    this.abort(new JournalError("closed"))
  }

  /** Gives up on this worker; anything it has not answered is reported as `error`. */
  abort(error: JournalError): void {
    if (this.settled) return
    this.settled = true
    if (connection === this) connection = null
    for (const id of [...this.pending.keys()]) {
      const pending = this.pending.get(id)
      if (!pending) continue
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
    this.worker.terminate()
    this.notify(error)
  }

  // A malformed reply may follow a committed write. Only a validated error
  // reply can establish a definite rejection and bypass receipt lookup.
  private onMessage(message: unknown): void {
    if (this.settled) return
    if (!Schema.is(JournalResponseSchema)(message)) return this.abort(new JournalError("storage"))
    if (message.type === "ready") {
      if (this.generation !== 0) return this.abort(new JournalError("storage"))
      this.generation = message.generation
      return this.notify()
    }
    if (message.type !== "reply") return this.abort(new JournalError(message.type === "busy" ? "busy" : "unavailable"))
    const pending = this.pending.get(message.id)
    if (!pending || !matches(pending.request, message)) return this.abort(new JournalError("storage"))
    clearTimeout(pending.timer)
    this.pending.delete(message.id)
    if (message.ok) pending.resolve(message.result)
    else pending.reject(new JournalError(message.code, message.receipt ?? undefined))
  }
}

/** Sends one request to the worker, opening it first if needed. */
export async function request(command: JournalCommand, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
  try {
    connection ??= new Connection()
  } catch {
    throw new JournalError("unavailable")
  }
  const current = connection
  await current.ready
  return current.send(command, timeoutMs)
}

/** Closes the worker: the database, the writer lock and the recording keys go with it. */
export async function release(): Promise<void> {
  const current = connection
  connection = null
  if (current) await current.release()
}
