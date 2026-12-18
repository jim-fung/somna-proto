import { Schema } from "effect"
import { voice } from "../../../../packages/database/browser/voice.ts"
import { VoiceLanguage, type VoiceItem } from "../../../../packages/domain/src/voice.ts"
import { AnalysisIssue, Purpose, analyze, requireOwner } from "./Analysis.ts"

const prefix = (owner: string) => "somna.voice.wait.v1:" + owner + ":"
const key = (owner: string, id: string) => prefix(owner) + id
export const queueEvent = "somna:voice-queue"
const notify = () => window.dispatchEvent(new Event(queueEvent))
export const Ticket = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)), nonce: Schema.String.check(Schema.isUUID(4)),
  revision: Schema.Number, at: Schema.Number, until: Schema.Number, purpose: Purpose,
  language: VoiceLanguage, state: Schema.Literals(["waiting", "sending", "interrupted"])
})
type Ticket = typeof Ticket.Type
const active = new Map<string, AbortController>()

function read(owner: string, id: string) {
  try {
    const data = Schema.decodeUnknownSync(Ticket)(JSON.parse(localStorage.getItem(key(owner, id)) ?? "null"))
    return data.id !== id ? null : data
  } catch { return null }
}

function write(owner: string, ticket: Ticket) {
  localStorage.setItem(key(owner, ticket.id), JSON.stringify(ticket))
  notify()
}

export function waiting(owner: string): Ticket[] {
  try {
    const start = prefix(owner)
    return Object.keys(localStorage).filter(k => k.startsWith(start)).flatMap(k => {
      const t = read(owner, k.slice(start.length))
      if (!t) return []
      return [t.state === "sending" && !active.has(t.nonce) ? { ...t, state: "interrupted" as const } : t]
    }).sort((a, b) => a.at - b.at)
  } catch { return [] }
}

export function cancelDeferred(owner: string, id: string, expected?: string) {
  const prior = read(owner, id)
  if (!prior || (expected && prior.nonce !== expected)) return
  active.get(prior.nonce)?.abort()
  localStorage.removeItem(key(owner, id))
  notify()
}

export function cancelRequests(owner: string, purpose?: Purpose) {
  for (const t of waiting(owner)) if (purpose === undefined || t.purpose === purpose) cancelDeferred(owner, t.id, t.nonce)
}

// A deliberate one-use grant. No speech, tags, names or generated text are
// duplicated in the queue. Live sessions never enter it.
export async function defer(owner: string, item: VoiceItem, purpose: Purpose, language: VoiceLanguage) {
  const saved = await voice.get(owner, item.id)
  requireOwner(owner)
  if (!saved || saved.revision !== item.revision || saved.state !== "kept" || !saved.chunks ||
      !saved.analysisUntil || saved.analysisUntil <= Date.now() ||
      (purpose === "tone" ? saved.tone : saved.transcript)) throw new AnalysisIssue("Reopen the saved recording before queuing.")
  const nonce = crypto.randomUUID()
  cancelDeferred(owner, item.id)
  write(owner, { nonce, id: item.id, revision: item.revision, at: item.createdAt, until: saved.analysisUntil,
    purpose, language, state: "waiting" })
  if (read(owner, item.id)?.nonce !== nonce) throw new AnalysisIssue("This browser couldn't save your request.")
}

/** Only after a successful authenticated catch-up. Claim before dispatch and
 * never resend a job whose response could have been lost. The normal sync
 * coordinator keeps running while the worker is busy, including for wipes. */
export async function dispatchNext(owner: string, signal: AbortSignal, blocked: Set<string>, changed: (id: string) => void) {
  for (const t of waiting(owner)) {
    if (signal.aborted || document.hidden || !navigator.onLine) return
    const { id, nonce, purpose, language } = t
    if (blocked.has(id)) continue
    const item = await voice.get(owner, id)
    if (!item || item.state !== "kept" || !item.chunks || item.revision !== t.revision ||
        item.analysisUntil !== t.until || t.until <= Date.now() || (purpose === "tone" ? item.tone : item.transcript)) {
      cancelDeferred(owner, id, nonce)
      continue
    }
    if (t.state !== "waiting") continue
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    const check = (state: Ticket["state"]) => {
      combined.throwIfAborted()
      requireOwner(owner)
      const current = read(owner, id)
      if (current?.nonce !== nonce || current.state !== state || document.hidden || t.until <= Date.now()) {
        throw new AnalysisIssue("The queue changed.")
      }
    }
    active.set(nonce, controller)
    try {
      check("waiting")
      const result = await analyze(voice, { ownerId: owner, item, purpose, language, attempt: nonce }, combined, () => {
        check("waiting")
        write(owner, { ...t, state: "sending" })
        check("sending")
      })
      check("sending")
      await voice.update(owner, id, purpose === "tone"
        ? { tone: result, toneApproved: false } : { transcript: result }, t.revision)
      cancelDeferred(owner, id, nonce)
      changed(id)
    } catch {
      const current = read(owner, id)
      if (current?.nonce === nonce && (!signal.aborted || current.state === "sending")) {
        write(owner, { ...t, state: "interrupted" })
      }
    } finally {
      active.delete(nonce)
      notify()
    }
  }
}
