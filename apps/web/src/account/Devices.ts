/**
 * This installation as a device of each account it has signed into.
 *
 * A verified sign-in registers the installation and stores one status-only
 * credential per account, outside the session. With it the device can ask
 * whether it was locked or whether the account was deleted, also after
 * signing out and with an expired session. The credential cannot open a
 * journal or upload anything.
 *
 * The server is asked on launch, on return to the foreground, on reconnect
 * and at a slow interval while a credential exists. A lock or removal is
 * applied here first and acknowledged only once that succeeded, so a failed
 * cleanup is simply tried again. Nothing here puts a token in a URL or a log.
 */
import { currentVisit } from "./Privacy.ts"
import { Effect, type Redacted, Schema } from "effect"
import { AccountUnavailable, closeAccount } from "./AccountApi.ts"
import { journal, JournalError } from "../../../../packages/database/browser/index.ts"
import { announceLock, bindingKey, lockKey, lockBound, parseBinding, reopenBound } from "./Binding.ts"
import { attempts, pending } from "../review/Attempts.ts"
import { liveActivity } from "../capture/LiveHistory.ts"
import { cancelRequests } from "../review/Deferred.ts"

const DEVICE_PREFIX = "somna.device.v1:"
const CLEAR_PREFIX = "somna.clear-pending.v1:"
export const clearEvent = "somna:clear-updated"
export const isClearKey = (key: string | null) => key === null || key.startsWith(CLEAR_PREFIX)
const CLOSURE_PREFIX = "somna.closure.v1:"
export const closureEvent = "somna:closure-updated"
const REQUEST_PREFIX = "somna.closure-request.v1:"
export const requestEvent = "somna:closure-request-updated"
/** Keys whose change in another tab can change what the deletion notice says. */
export const isRequestKey = (key: string | null): boolean =>
  key === null || key.startsWith(REQUEST_PREFIX) || key.startsWith(CLOSURE_PREFIX)
export const isClosureKey = (key: string | null) => key === null || key.startsWith(CLOSURE_PREFIX)
/** Slow enough to stay quiet, quick enough to notice a lock made elsewhere. */
const POLL_MS = 15_000
const TIMEOUT_MS = 8_000

const Decision = Schema.Literals(["active", "lock", "erase"])

const RegisterReply = Schema.Struct({
  deviceId: Schema.String,
  token: Schema.String,
  revision: Schema.Number
})

/** `receipt` is a short opaque reference. `receiptToken` exchanges the credential for a closure-only handle. */
const StatusReply = Schema.Struct({
  deviceId: Schema.String,
  revision: Schema.Number,
  decision: Decision,
  receipt: Schema.optionalKey(Schema.String),
  remaining: Schema.optionalKey(Schema.Number),
  complete: Schema.optionalKey(Schema.Boolean),
  receiptToken: Schema.optionalKey(Schema.String)
})

const ReceiptReply = Schema.Struct({
  receipt: Schema.String,
  remaining: Schema.Number,
  complete: Schema.Boolean
})

/** What is kept per account while it exists here. `revoked` lasts until a fresh explicit login. */
const DeviceRecord = Schema.Struct({
  deviceId: Schema.String,
  token: Schema.String,
  revision: Schema.Number,
  revoked: Schema.optionalKey(Schema.Boolean)
})

/**
 * What clearing this phone would discard, as the journal sees it right now.
 * `pending` counts changes not yet synced and includes `wipes`, the removals
 * still on their way. `token` is the journal's word for exactly this state.
 * These counts are copies that exist nowhere else: `localFields`,
 * approved details that survive only on this phone after a cloud-only expiry
 * and have no pending write; `originals`, kept recordings made here whose
 * audio has not been copied; `withdrawals`, removal requests that have not
 * reached the server. Each enters the token, so a later change to one of
 * them asks for a fresh look.
 */
export const ClearPreview = Schema.Struct({
  wipes: Schema.Number,
  pending: Schema.Number,
  drafts: Schema.Number,
  localFields: Schema.Number,
  originals: Schema.Number,
  expiredOriginals: Schema.Number,
  downloads: Schema.Number,
  withdrawals: Schema.Number,
  token: Schema.String
})
export type ClearPreview = typeof ClearPreview.Type

/** The journal could not say what clearing would discard. Nothing may be cleared. */
export class ClearUnavailable extends Error {
  constructor() {
    super("The journal could not be inspected")
  }
}

/** The journal changed since it was inspected. Nothing was cleared. */
export class ClearChanged extends Error {
  constructor() {
    super("The journal changed since it was inspected")
  }
}

/** What may remain after this account's data was erased: a reference and two counts, never any content. */
const ClosureRecord = Schema.Struct({
  receipt: Schema.optionalKey(Schema.String),
  receiptToken: Schema.optionalKey(Schema.String),
  remaining: Schema.optionalKey(Schema.Number),
  complete: Schema.optionalKey(Schema.Boolean)
})
type DeviceRecord = typeof DeviceRecord.Type
type ClosureRecord = typeof ClosureRecord.Type

export interface Closure {
  readonly ownerId: string
  readonly record: ClosureRecord
}

/** The server refused. Only the status is kept: never a path or a payload. */
class Refused extends Error {
  constructor(readonly status: number) {
    super("The account request was refused")
  }
}

const readDevice = (ownerId: string): DeviceRecord | null => {
  try {
    const raw = localStorage.getItem(DEVICE_PREFIX + ownerId)
    return raw === null ? null : Schema.decodeUnknownSync(DeviceRecord)(JSON.parse(raw))
  } catch {
    return null
  }
}

/**
 * The note that a clear of this account is under way. With a token, the
 * clear was confirmed against an inspection and starts only while that
 * inspection still holds. An older note is just the word "pending".
 */
const ClearMarker = Schema.Struct({ token: Schema.optionalKey(Schema.String) })

const readClearMarker = (ownerId: string): typeof ClearMarker.Type | null => {
  const raw = localStorage.getItem(CLEAR_PREFIX + ownerId)
  if (raw === null) return null
  try {
    return Schema.decodeUnknownSync(ClearMarker)(JSON.parse(raw))
  } catch {
    return {}
  }
}

const readClosure = (ownerId: string): ClosureRecord | null => {
  try {
    const raw = localStorage.getItem(CLOSURE_PREFIX + ownerId)
    return raw === null ? null : Schema.decodeUnknownSync(ClosureRecord)(JSON.parse(raw))
  } catch {
    return null
  }
}

const write = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage refused: this holds for the page only.
  }
}

const remove = (key: string): void => {
  try {
    localStorage.removeItem(key)
  } catch {
    // Nothing to remove.
  }
}

const stored = (prefix: string): Array<string> => {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
  } catch {
    return []
  }
}

async function post(path: string, body: unknown, session: boolean, ownerId?: string): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (ownerId !== undefined) headers["X-Somna-Owner"] = ownerId
  const response = await fetch("/api/account/" + path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    // Status, acknowledgement and receipt need no session cookie.
    credentials: session ? "same-origin" : "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!response.ok) throw new Refused(response.status)
  return await response.json()
}

/** A general name for this browser on this system. It names no person and nothing installed beyond the browser. */
const deviceLabel = (): string => {
  const agent = navigator.userAgent
  const system = /Android/i.test(agent)
    ? "Android"
    : /iPhone|iPad|iPod/i.test(agent)
      ? "iPhone"
      : /Mac OS X|Macintosh/i.test(agent)
        ? "Mac"
        : /Windows/i.test(agent)
          ? "Windows"
          : /Linux|X11/i.test(agent)
            ? "Linux"
            : "this device"
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /OPR\//.test(agent)
      ? "Opera"
      : /Chrome\//.test(agent)
        ? "Chrome"
        : /Firefox\//.test(agent)
          ? "Firefox"
          : /Safari\//.test(agent)
            ? "Safari"
            : "Browser"
  return `${browser} on ${system}`.slice(0, 48)
}

// ---- Asking the server -----------------------------------------------------------------------

let running: { visit: number, done: Promise<void> } | null = null
let watching = false

const whenReachable = () => { if (!document.hidden) void checkDevices() }

/** Asks whenever the page comes back, the network returns, and at a slow interval while a credential exists. */
const watch = (): void => {
  if (watching) return
  watching = true
  window.addEventListener("online", whenReachable)
  window.addEventListener("pageshow", whenReachable)
  document.addEventListener("visibilitychange", whenReachable)
  setInterval(() => {
    if (pendingClear() || stored(DEVICE_PREFIX).length > 0) whenReachable()
  }, POLL_MS)
}

// The journal lives in a worker. Consent and live cleanup receipts live
// on this installation, so include their identities in the same decision.
async function outstanding(owner: string) {
  const keys = [
    ...attempts(owner).filter(a => pending(a) || a.state === "sending").map(a => a.attempt),
    ...liveActivity(owner).filter(a => a.check).map(a => a.key)
  ].sort()
  if (!keys.length) return { count: 0, digest: "" }
  const bytes = new TextEncoder().encode(JSON.stringify(keys))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return { count: keys.length, digest: Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") }
}

/**
 * Inspects what clearing this phone would discard. A journal that cannot
 * answer gives no token, and without a token nothing is offered.
 */
export async function previewClear(ownerId: string): Promise<ClearPreview> {
  try {
    const state = await journal.clearPreview(ownerId)
    const requests = await outstanding(ownerId)
    return Schema.decodeUnknownSync(ClearPreview)({
      ...state, withdrawals: requests.count, token: state.token + "." + requests.digest
    })
  } catch {
    throw new ClearUnavailable()
  }
}

/** Only a server-directed account erasure runs without a local confirmation token. */
async function eraseLocal(ownerId: string, token?: string): Promise<void> {
  const [inventory, expected = ""] = token?.split(".") ?? []
  if (token !== undefined && (await outstanding(ownerId)).digest !== expected) throw new JournalError("conflict")
  await journal.clear(ownerId, inventory)
  // Permissions and evidence that belong to this account alone.
  const own = ":" + ownerId
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith("somna.") || key === DEVICE_PREFIX + ownerId || key === CLOSURE_PREFIX + ownerId ||
        key === CLEAR_PREFIX + ownerId) continue
    if (key.endsWith(own) || key.includes(own + ":")) remove(key)
  }
}

// A local clear is independent of the session and works offline. A crash or
// failed key removal must leave enough information to finish on the next open.
export const pendingClear = () => stored(CLEAR_PREFIX).length > 0
const clearPending = (ownerId: string) => localStorage.getItem(CLEAR_PREFIX + ownerId) !== null
const finishClear = async (ownerId: string) => {
  const run = async () => {
    if (!clearPending(ownerId)) return
    if (parseBinding(localStorage.getItem(bindingKey)) === ownerId) {
      lockBound()
      announceLock()
    }
    // A legacy marker has no reviewed inventory. It can only finish if
    // there are no outstanding local changes. Keep the token across retries.
    const token = readClearMarker(ownerId)?.token ?? ""
    try {
      await eraseLocal(ownerId, token)
    } catch (error) {
      if (!(error instanceof JournalError && error.code === "conflict")) throw error
      remove(CLEAR_PREFIX + ownerId)
      window.dispatchEvent(new Event(clearEvent))
      throw new ClearChanged()
    }
    remove(CLEAR_PREFIX + ownerId)
    if (clearPending(ownerId)) throw new Error("Removal is pending")
    window.dispatchEvent(new Event(clearEvent))
  }
  // Recheck the marker inside the lock. A stale tab must never clear a fresh
  // journal downloaded after another tab has finished this removal.
  return navigator.locks ? navigator.locks.request(CLEAR_PREFIX + ownerId, run) : run()
}

/**
 * Locks first, then erases if that is the decision, and only then tells the
 * server. This window must also hide the journal before the network wait.
 */
async function apply(ownerId: string, record: DeviceRecord, reply: typeof StatusReply.Type): Promise<void> {
  const bound = parseBinding(localStorage.getItem(bindingKey)) === ownerId
  write(DEVICE_PREFIX + ownerId, { ...record, revoked: true })
  if (reply.decision === "erase" && reply.receipt && !readClosure(ownerId)) {
    write(CLOSURE_PREFIX + ownerId, { receipt: reply.receipt, remaining: reply.remaining, complete: false })
  }
  // A verified lock or erasure supersedes the pending request. Notify the
  // writing tab as well as the other tabs that receive storage events.
  if (readRequest(ownerId)) {
    remove(REQUEST_PREFIX + ownerId)
    announceRequest()
  }
  if (bound) {
    lockBound()
    announceLock()
  }
  try {
    cancelRequests(ownerId)
    if (reply.decision === "erase") await eraseLocal(ownerId)
    const acked = Schema.decodeUnknownSync(StatusReply)(await post("ack", { token: record.token, revision: reply.revision }, false))
    if (acked.deviceId !== record.deviceId || acked.revision !== reply.revision || acked.decision !== reply.decision) return
    if (reply.decision === "lock" && (readDevice(ownerId)?.revision ?? Infinity) <= reply.revision) {
      write(DEVICE_PREFIX + ownerId, { ...record, revoked: true, revision: reply.revision })
    }
    if (reply.decision === "erase") {
      const latest = { ...record, ...reply, ...acked }
      write(CLOSURE_PREFIX + ownerId, {
        ...(latest.receiptToken === undefined ? {} : { receiptToken: latest.receiptToken }),
        ...(latest.receipt === undefined ? {} : { receipt: latest.receipt }),
        ...(latest.remaining === undefined ? {} : { remaining: latest.remaining }),
        ...(latest.complete === undefined ? {} : { complete: latest.complete })
      })
      // The closure handle takes the place of a credential that could only report this same decision.
      if (latest.receiptToken && readClosure(ownerId)?.receiptToken === latest.receiptToken) remove(DEVICE_PREFIX + ownerId)
    }
  } finally {
    if (reply.decision === "erase") window.dispatchEvent(new Event(closureEvent))
  }
}

async function poll(): Promise<void> {
  for (const ownerId of stored(CLEAR_PREFIX)) {
    await finishClear(ownerId).catch(() => undefined)
  }
  // Offline nothing changes: ordinary loss of the network keeps offline access.
  if (!navigator.onLine) return
  for (const ownerId of stored(DEVICE_PREFIX)) {
    const record = readDevice(ownerId)
    if (record === null) {
      remove(DEVICE_PREFIX + ownerId)
      continue
    }
    const request = readRequest(ownerId)
    const settle = request && request.deviceId === record.deviceId && (request.state === "sent" ||
      (request.state === "sending" && Math.abs(Date.now() - request.at) > 32_000))
    let reply: typeof StatusReply.Type
    try {
      reply = Schema.decodeUnknownSync(StatusReply)(await post("status", { token: record.token, ...(settle ? { settleClose: request.revision } : {}) }, false))
    } catch {
      // A refusal or a timeout is not an authenticated erase or lock decision.
      continue
    }
    const current = readDevice(ownerId)
    if (!current || reply.deviceId !== current.deviceId || current.token !== record.token ||
      reply.revision < current.revision || current.revision !== record.revision) continue
    if (reply.decision === "lock" && current.revoked && current.revision === reply.revision) continue
    if (reply.decision === "active") {
      if (settle && reply.revision > request.revision && !current.revoked) {
        write(DEVICE_PREFIX + ownerId, { ...record, revision: reply.revision })
        withdrawClosure(ownerId, request.request)
        continue
      }
      // Active again, but a device that was told to lock stays locked here until someone signs in on it.
      if (record.revoked === undefined && reply.revision !== record.revision) write(DEVICE_PREFIX + ownerId, { ...record, revision: reply.revision })
      continue
    }
    // A failed cleanup stays unacknowledged and cannot delay unrelated owners.
    await apply(ownerId, record, reply).catch(() => undefined)
  }
}

/** Polls now for every account that left a credential here, and applies any lock or removal. Safe to call often. */
export function checkDevices(): Promise<void> {
  watch()
  // A poll started before a suspension cannot certify a restored page.
  const visit = currentVisit()
  if (running?.visit === visit) return running.done
  const done = poll().catch(() => undefined).finally(() => {
    if (running?.done === done) running = null
  })
  running = { visit, done }
  return done
}

/** Whether this device holds a credential for the account. */
export const hasDevice = (ownerId: string): boolean => readDevice(ownerId) !== null

/** Whether the server told this device to lock the account. Only a fresh explicit login lifts it. */
export const isRevoked = (ownerId: string): boolean => readDevice(ownerId)?.revoked === true

/** The accounts whose device lock still holds on this phone. */
export const revokedOwners = (): Array<string> => stored(DEVICE_PREFIX).filter((ownerId) => isRevoked(ownerId))

/** Lifts such a lock for this device. Called for an explicit verified login, so a failed registration cannot re-lock. */
export const clearRevoked = (ownerId: string): void => {
  const record = readDevice(ownerId)
  if (record !== null && record.revoked !== undefined) {
    write(DEVICE_PREFIX + ownerId, { deviceId: record.deviceId, token: record.token, revision: record.revision })
  }
}

/**
 * Registers this installation with a verified session. After a fresh login
 * the server links it to the same device through the previous credential and
 * the device is active again here.
 */
export async function registerDevice(ownerId: string): Promise<void> {
  watch()
  if (clearPending(ownerId)) await finishClear(ownerId)
  const previous = readDevice(ownerId)?.token
  const reply = Schema.decodeUnknownSync(RegisterReply)(
    await post("register", { label: deviceLabel(), ...(previous === undefined ? {} : { previous }) }, true, ownerId)
  )
  write(DEVICE_PREFIX + ownerId, { deviceId: reply.deviceId, token: reply.token, revision: reply.revision })
  if (readDevice(ownerId)?.token !== reply.token) throw new Error("Cannot save the device credential")
}

/** Ends the session of the account bound right now, as far as the server is reachable. */
const endSession = async (): Promise<void> => {
  await fetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS)
  }).catch(() => undefined)
}

/**
 * The deliberate clearing of this phone for one account. It locks the account
 * first so nothing is written or shown while the removal runs, removes the
 * account's data, and signs out. The data is not recovered from here later.
 *
 * With a token from `previewClear`, the journal is asked first whether it
 * still looks as it did. A journal that changed, or cannot answer, throws
 * `ClearChanged` or `ClearUnavailable` before anything is locked or noted.
 */
export async function clearDevice(ownerId: string, token: string): Promise<void> {
  const seen = await previewClear(ownerId)
  if (seen.token !== token) throw new ClearChanged()
  const bound = parseBinding(localStorage.getItem(bindingKey)) === ownerId
  write(CLEAR_PREFIX + ownerId, { token })
  if (readClearMarker(ownerId)?.token !== token) throw new ClearUnavailable()
  if (bound) {
    lockBound()
    announceLock()
  }
  await Promise.all([finishClear(ownerId), bound ? endSession() : undefined])
}

// ---- Closure status --------------------------------------------------------------------------

/** The closure records kept here, one per erased account. They hold no content. A deletion still running comes first. */
export const closures = (): Array<Closure> =>
  stored(CLOSURE_PREFIX)
    .map((ownerId) => ({ ownerId, record: readClosure(ownerId) }))
    .filter((entry): entry is Closure => entry.record !== null)
    .sort((a, b) => Number(finished(a.record)) - Number(finished(b.record)))

/** The service reports its own completion separately from installation receipts. */
export const finished = (record: ClosureRecord): boolean => record.complete === true && record.remaining === 0

export const rememberClosure = (ownerId: string, record: ClosureRecord): void => {
  write(CLOSURE_PREFIX + ownerId, record)
}

/** Asks for the current deletion status with the closure-only handle. */
export async function refreshClosure(closure: Closure): Promise<ClosureRecord> {
  if (closure.record.receiptToken === undefined) return closure.record
  const reply = Schema.decodeUnknownSync(ReceiptReply)(await post("receipt", { receiptToken: closure.record.receiptToken }, false))
  return { ...closure.record, receipt: reply.receipt, remaining: reply.remaining, complete: reply.complete }
}

export const dismissClosure = (ownerId: string): void => {
  const record = readClosure(ownerId)
  if (!record || !finished(record)) return
  remove(CLOSURE_PREFIX + ownerId)
}

// ---- Deletion request ------------------------------------------------------------------------

/**
 * A deletion asked of the server from this phone. `request` is written before
 * anything is sent, so the request has an identity that outlives the page.
 * `sending` waits for the first reply. `sent` means the server's answer was not received; `accepted` means it was.
 */
const RequestRecord = Schema.Struct({
  request: Schema.String, deviceId: Schema.String, revision: Schema.Int,
  at: Schema.Number,
  state: Schema.Literals(["sending", "sent", "accepted"])
})

export interface ClosureRequest {
  readonly ownerId: string
  readonly record: typeof RequestRecord.Type
}

const readRequest = (ownerId: string): typeof RequestRecord.Type | null => {
  const raw = localStorage.getItem(REQUEST_PREFIX + ownerId)
  if (raw === null) return null
  try {
    return Schema.decodeUnknownSync(RequestRecord)(JSON.parse(raw))
  } catch {
    // Unreadable, but present: treated as a request whose answer is not known.
    return { request: "", deviceId: "", revision: 0, at: 0, state: "sent" }
  }
}

const announceRequest = (): void => {
  window.dispatchEvent(new Event(requestEvent))
}

/** Requests the server has not yet confirmed to this phone with a receipt. */
export const closureRequests = (): Array<ClosureRequest> =>
  stored(REQUEST_PREFIX)
    .flatMap((ownerId) => {
      const record = readRequest(ownerId)
      // Once the server's decision reached this phone the request is settled by the closure record.
      return record === null || readClosure(ownerId) !== null ? [] : [{ ownerId, record }]
    })
    .sort((a, b) => a.record.at - b.record.at)

/** Accounts with a deletion asked of the server: a request still open, or a closure under way. */
export const closureOwners = (): Array<string> => [...new Set([...stored(REQUEST_PREFIX), ...stored(CLOSURE_PREFIX)])]

const refused = new Set<string>()
export const takeClosureRefusal = (ownerId: string) => refused.delete(ownerId)

function withdrawClosure(ownerId: string, request: string) {
  if (readRequest(ownerId)?.request !== request) return
  remove(REQUEST_PREFIX + ownerId)
  if (localStorage.getItem(lockKey) && !localStorage.getItem(bindingKey) && !isRevoked(ownerId)) {
    refused.add(ownerId)
    reopenBound(ownerId)
  }
  announceRequest()
}

/** Only an opaque identity survives interruption. Refuse to send unless a
 * later status poll can settle this exact device revision. */
export async function requestClosure(ownerId: string, password: Redacted.Redacted<string>): Promise<void> {
  const identity = await navigator.locks.request(REQUEST_PREFIX + ownerId, () => {
    const device = readDevice(ownerId)
    if (!device || device.revoked || readRequest(ownerId) ||
        parseBinding(localStorage.getItem(bindingKey)) !== ownerId || localStorage.getItem(lockKey)) {
      throw new Error("Cannot verify this installation")
    }
    const identity = { request: crypto.randomUUID(), deviceId: device.deviceId, revision: device.revision }
    localStorage.setItem(REQUEST_PREFIX + ownerId, JSON.stringify({ ...identity, at: Date.now(), state: "sending" }))
    lockBound()
    announceLock()
    announceRequest()
    if (!localStorage.getItem(lockKey) || localStorage.getItem(bindingKey)) throw new Error("Could not lock this device")
    return identity
  })
  const outcome = await Effect.runPromise(closeAccount(ownerId, password, identity).pipe(
    Effect.match({
      onSuccess: () => "accepted" as const,
      onFailure: error => error instanceof AccountUnavailable ? "sent" as const : "refused" as const
    })
  ))
  const current = readRequest(ownerId)
  if (current?.request === identity.request) {
    if (outcome === "refused") withdrawClosure(ownerId, identity.request)
    else {
      write(REQUEST_PREFIX + ownerId, { ...current, state: outcome })
      announceRequest()
    }
  }
  await checkDevices()
}
