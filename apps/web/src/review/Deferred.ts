import { attempts, pending, reconcile, requestWithdrawal } from "./Attempts.ts"
import { Schema } from "effect"
import { voice } from "../../../../packages/database/browser/voice.ts"
import { VoiceLanguage, type VoiceItem } from "../../../../packages/domain/src/voice.ts"
import { AnalysisIssue, Purpose, analyze, disclosure, requireOwner } from "./Analysis.ts"

const prefix = (owner: string) => "somna.voice.wait.v1:" + owner + ":"
const key = (owner: string, id: string, purpose: Purpose) => prefix(owner) + id + ":" + purpose
export const queueEvent = "somna:voice-queue"
const notify = () => window.dispatchEvent(new Event(queueEvent))
export const Ticket = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)), nonce: Schema.String.check(Schema.isUUID(4)),
  revision: Schema.Number, at: Schema.Number, until: Schema.Number, purpose: Purpose,
  grant: Schema.String, language: VoiceLanguage, state: Schema.Literals(["waiting", "sending", "interrupted"])
})
type Ticket = typeof Ticket.Type
const active = new Map<string, AbortController>()

function read(owner: string, id: string, purpose: Purpose) {
  try {
    const data = Schema.decodeUnknownSync(Ticket)(JSON.parse(localStorage.getItem(key(owner, id, purpose)) ?? "null"))
    return data.id !== id || data.purpose !== purpose ? null : data
  } catch { return null }
}

function write(owner: string, ticket: Ticket) {
  localStorage.setItem(key(owner, ticket.id, ticket.purpose), JSON.stringify(ticket))
  notify()
}

export function waiting(owner: string): Ticket[] {
  try {
    const start = prefix(owner)
    return Object.keys(localStorage).filter(k => k.startsWith(start)).flatMap(k => {
      const [id, purpose] = k.slice(start.length).split(":")
      // A legacy one-purpose ticket has no named processor and cannot authorize a dispatch.
      if (!Schema.is(Purpose)(purpose)) { localStorage.removeItem(k); return [] }
      const t = read(owner, id!, purpose)
      if (!t) return []
      if (t.grant !== disclosure(purpose)) return [{ ...t, state: "interrupted" as const }]
      return [t.state === "sending" && !active.has(t.nonce) ? { ...t, state: "interrupted" as const } : t]
    }).sort((a, b) => a.at - b.at)
  } catch { return [] }
}

export function cancelDeferred(owner: string, id: string, expected?: string, only?: Purpose) {
  for (const purpose of ["transcribe", "tone"] as const) {
    if (only && purpose !== only) continue
    const prior = read(owner, id, purpose)
    if (!prior || (expected && prior.nonce !== expected)) continue
    active.get(prior.nonce)?.abort()
    if (prior.state !== "waiting") void requestWithdrawal(owner, prior.nonce)
    localStorage.removeItem(key(owner, id, purpose))
    notify()
  }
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
  cancelDeferred(owner, item.id, undefined, purpose)
  write(owner, { nonce, id: item.id, revision: item.revision, at: item.createdAt, until: saved.analysisUntil,
    grant: disclosure(purpose), purpose, language, state: "waiting" })
  if (read(owner, item.id, purpose)?.nonce !== nonce) throw new AnalysisIssue("This browser couldn't save your request.")
}

/** Only after a successful authenticated catch-up. Claim before dispatch and
 * never resend a job whose response could have been lost. The normal sync
 * coordinator keeps running while the worker is busy, including for wipes. */
export async function dispatchNext(owner: string, signal: AbortSignal, blocked: Set<string>, changed: (id: string) => void) {
  for (const attempt of attempts(owner).filter(pending)) {
    if (signal.aborted || document.hidden || !navigator.onLine) return
    await reconcile(owner, attempt)
  }
  for (const t of waiting(owner)) {
    if (signal.aborted || document.hidden || !navigator.onLine) return
    const { id, nonce, purpose, language } = t
    if (blocked.has(id)) continue
    const latest = read(owner, id, purpose)
    if (!latest || latest.nonce !== nonce || latest.grant !== disclosure(purpose)) continue
    const item = await voice.get(owner, id)
    if (!item || item.state !== "kept" || !item.chunks || item.revision !== latest.revision ||
        item.analysisUntil !== t.until || t.until <= Date.now() || (purpose === "tone" ? item.tone : item.transcript)) {
      cancelDeferred(owner, id, nonce)
      continue
    }
    if (latest.state !== "waiting") continue
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    const check = (state: Ticket["state"]) => {
      combined.throwIfAborted()
      requireOwner(owner)
      const current = read(owner, id, purpose)
      if (current?.nonce !== nonce || current.state !== state || document.hidden || t.until <= Date.now()) {
        throw new AnalysisIssue("The queue changed.")
      }
    }
    active.set(nonce, controller)
    try {
      check("waiting")
      const result = await analyze(voice, { ownerId: owner, item, purpose, language, attempt: nonce }, combined, () => {
        check("waiting")
        write(owner, { ...latest, state: "sending" })
        check("sending")
      })
      check("sending")
      const saved = await voice.update(owner, id, purpose === "tone"
        ? { tone: result, toneApproved: false } : { transcript: result }, latest.revision)
      // Only this known write to the other field can advance a sibling grant.
      const other = read(owner, id, purpose === "tone" ? "transcribe" : "tone")
      if (other?.state === "waiting" && other.revision === latest.revision && other.until === latest.until) {
        write(owner, { ...other, revision: saved.revision })
      }
      cancelDeferred(owner, id, nonce)
      changed(id)
    } catch {
      const current = read(owner, id, purpose)
      if (current?.nonce === nonce && (!signal.aborted || current.state === "sending")) {
        write(owner, { ...latest, state: "interrupted" })
      }
    } finally {
      active.delete(nonce)
      notify()
    }
  }
}
