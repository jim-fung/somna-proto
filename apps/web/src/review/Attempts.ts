import { Schema } from "effect"
import { privateSignal } from "../account/Privacy.ts"
import { bindingKey, lockKey, parseBinding } from "../account/Binding.ts"

// Store only the information needed to identify, withdraw and reconcile an
// already authorized send. These records cannot replay audio.
const uuid = Schema.String.check(Schema.isUUID(4))
export const Attempt = Schema.Struct({
  id: uuid, attempt: uuid, generation: uuid,
  purpose: Schema.Literals(["tone", "transcribe"]),
  consent: Schema.String, recipient: Schema.String, at: Schema.Int, until: Schema.Int,
  state: Schema.Literals(["sending", "unknown", "withdraw", "acknowledged", "completed", "not_sent", "uncertain"])
})
export type Attempt = typeof Attempt.Type
const Outcome = Schema.Struct({
  outcome: Schema.NullOr(Schema.Struct({
    purpose: Attempt.fields.purpose, recipient: Schema.String, withdrawn_at: Schema.NullOr(Schema.Number),
    phase: Schema.Literals(["reserved", "dispatched", "not_sent", "completed", "uncertain"])
  }))
})
export const attemptPrefix = "somna.voice.attempt.v1:"
export const attemptEvent = "somna:voice-attempt"
const key = (owner: string, nonce: string) => attemptPrefix + owner + ":" + nonce
const active = new Set<string>()
const checking = new Map<string, Promise<void>>()
const eligible = (owner: string) =>
  localStorage.getItem(lockKey) === null && parseBinding(localStorage.getItem(bindingKey)) === owner

function read(owner: string, nonce: string) {
  const raw = localStorage.getItem(key(owner, nonce))
  if (!raw) return
  const row = Schema.decodeUnknownSync(Attempt)(JSON.parse(raw))
  if (row.attempt !== nonce) throw new Error("Unrecognized voice receipt")
  return row
}

export function attempts(owner: string): Attempt[] {
  const start = attemptPrefix + owner + ":"
  const rows: Attempt[] = []
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith(start)) continue
    const row = read(owner, k.slice(start.length))
    if (!row) continue
    if (row.until <= Date.now()) {
      localStorage.removeItem(k)
      continue
    }
    rows.push(row.state === "sending" && !active.has(row.attempt) ? { ...row, state: "unknown" } : row)
  }
  return rows.sort((a, b) => b.at - a.at)
}

function write(owner: string, row: Attempt) {
  localStorage.setItem(key(owner, row.attempt), JSON.stringify(row))
  window.dispatchEvent(new Event(attemptEvent))
}

export const pending = (a: Attempt) =>
  a.state === "unknown" || a.state === "withdraw" || a.state === "acknowledged"

const headers = (owner: string, a: Attempt) => ({
  "X-Somna-Owner": owner, "X-Somna-Recording": a.id, "X-Somna-Attempt": a.attempt,
  "X-Somna-Generation": a.generation, "X-Somna-Mode": a.purpose,
  "X-Somna-Consent": a.consent, "X-Somna-Recipient": a.recipient, "X-Somna-Until": String(a.until)
})

async function settle(owner: string, a: Attempt) {
  if (!navigator.onLine || !eligible(owner) || a.until <= Date.now()) return
  const post = async (path: string) => {
    const response = await fetch("/api/voice/" + path, {
      method: "POST", headers: headers(owner, a), cache: "no-store", mode: "same-origin",
      credentials: "same-origin", redirect: "error", keepalive: path === "cancel",
      signal: path === "cancel" ? AbortSignal.timeout(5000) : AbortSignal.any([privateSignal(), AbortSignal.timeout(5000)])
    })
    if (!response.ok) throw new Error("Receipt pending")
    return response.json()
  }
  if (a.state === "withdraw") await post("cancel")
  if (!eligible(owner) || privateSignal().aborted) return
  const { outcome } = Schema.decodeUnknownSync(Outcome)(await post("attempt"))
  if (!outcome || outcome.purpose !== a.purpose || outcome.recipient !== a.recipient) return
  const current = read(owner, a.attempt)
  if (!current || !eligible(owner) || current.until <= Date.now()) return
  const state = outcome.phase === "reserved" || outcome.phase === "dispatched"
    ? outcome.withdrawn_at === null ? current.state : "acknowledged"
    : outcome.phase
  if (state !== current.state) write(owner, { ...current, state })
}

export function reconcile(owner: string, a: Attempt) {
  const k = key(owner, a.attempt)
  const prior = checking.get(k)
  if (prior) return prior
  const done = settle(owner, a).catch(() => undefined).finally(() => checking.delete(k))
  checking.set(k, done)
  return done
}

export function requestWithdrawal(owner: string, nonce: string) {
  const prior = read(owner, nonce)
  if (!prior || (prior.state !== "sending" && prior.state !== "unknown")) return
  const row = { ...prior, state: "withdraw" as const }
  write(owner, row)
  return reconcile(owner, row)
}

export function trackAttempt(owner: string, a: Attempt, signal: AbortSignal) {
  if (!eligible(owner)) throw new Error("Account changed")
  signal.throwIfAborted()
  active.add(a.attempt)
  try {
    write(owner, a)
  } catch (error) {
    active.delete(a.attempt)
    throw error
  }
  const withdraw = () => { void requestWithdrawal(owner, a.attempt) }
  signal.addEventListener("abort", withdraw, { once: true })
  return (completed: boolean) => {
    active.delete(a.attempt)
    signal.removeEventListener("abort", withdraw)
    if (signal.aborted) return
    // A withdrawal may have arrived in another tab while the upload ran.
    if (read(owner, a.attempt)?.state !== "sending") throw new Error("Request withdrawn")
    if (completed) {
      localStorage.removeItem(key(owner, a.attempt))
      window.dispatchEvent(new Event(attemptEvent))
    } else write(owner, { ...a, state: "unknown" })
  }
}
