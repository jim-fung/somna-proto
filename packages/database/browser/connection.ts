/**
 * The page's one link to the database worker at /db-worker.js, which owns the
 * on-device Turso database. Nothing is kept here: a rejected promise means the
 * worker did not confirm the request.
 */
import { JournalError, isJournalErrorCode } from "./errors.ts"
import type { JournalCommand } from "./protocol.ts"

const WORKER_URL = "/db-worker.js"
/** The first open also fetches and compiles the database WebAssembly. */
const OPEN_TIMEOUT_MS = 30_000
export const CALL_TIMEOUT_MS = 15_000
/** Reading a whole recording back decrypts every chunk before it is transferred. */
export const AUDIO_TIMEOUT_MS = 30_000
const CLOSE_TIMEOUT_MS = 5_000

interface Pending {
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.abort(new JournalError("unresponsive")), timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.worker.postMessage({ ...command, id })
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

  private onMessage(data: unknown): void {
    if (typeof data !== "object" || data === null) return
    const message = data as { type?: unknown; id?: unknown; ok?: unknown; result?: unknown; code?: unknown }
    if (message.type === "ready") return this.notify()
    if (message.type === "busy") return this.abort(new JournalError("busy"))
    if (message.type === "failed") return this.abort(new JournalError("unavailable"))
    if (typeof message.id !== "number") return
    const pending = this.pending.get(message.id)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending.delete(message.id)
    if (message.ok === true) pending.resolve(message.result)
    else {
      const code: unknown = message.code
      pending.reject(new JournalError(isJournalErrorCode(code) ? code : "storage"))
    }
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
