import { Schema } from "effect"
import type { VoiceItem, VoiceLanguage, VoiceService } from "../../../../packages/domain/src/voice.ts"
import { bindingKey, lockKey, parseBinding } from "../account/Binding.ts"

export const Purpose = Schema.Literals(["transcribe", "tone"])
export type Purpose = typeof Purpose.Type
export const DAY = 86_400_000

const Session = Schema.Struct({ user: Schema.Struct({ id: Schema.String }) })
const Capabilities = Schema.Struct({ transcribe: Schema.Boolean, tone: Schema.Boolean })
const ResponseBody = Schema.Struct({
  transcript: Schema.NullOr(Schema.String.check(Schema.isMaxLength(20_000))),
  tone: Schema.NullOr(Schema.String.check(Schema.isMaxLength(240)))
})

export class AnalysisIssue extends Error {}

const preferencesKey = (ownerId: string, purpose: Purpose) =>
  "somna.voice.local.v1:" + ownerId + ":" + purpose

// The preference skips a repeat disclosure. It never schedules a request on its own.
export function remembered(ownerId: string, purpose: Purpose): boolean {
  try {
    return localStorage.getItem(preferencesKey(ownerId, purpose)) === "yes"
  } catch {
    return false
  }
}

export function remember(ownerId: string, purpose: Purpose, enabled: boolean) {
  try {
    const key = preferencesKey(ownerId, purpose)
    if (enabled) localStorage.setItem(key, "yes")
    else localStorage.removeItem(key)
  } catch {
    throw new AnalysisIssue("This browser couldn't save your permission preference.")
  }
}

export function requireOwner(ownerId: string) {
  if (localStorage.getItem(lockKey) !== null || parseBinding(localStorage.getItem(bindingKey)) !== ownerId) {
    throw new AnalysisIssue("Sign in again before sending this recording.")
  }
}

function problem(status: number): AnalysisIssue {
  if (status === 401 || status === 403) return new AnalysisIssue("Sign in again to process audio. You can still review it here.")
  if (status === 413) return new AnalysisIssue("This recording is too large to process. You can still write your own notes.")
  if (status === 415 || status === 422) return new AnalysisIssue("The server couldn't read enough audio. You can still write your own notes.")
  if (status === 429 || status === 503) return new AnalysisIssue("This tool is unavailable right now. Try again later.")
  return new AnalysisIssue("The server couldn't complete this request. Your recording is still here.")
}

export async function send(path: string, signal: AbortSignal, options?: RequestInit): Promise<unknown> {
  const request = await fetch(path, {
    ...options, signal, mode: "same-origin", redirect: "error", cache: "no-store", credentials: "same-origin"
  })
  if (!request.ok) throw problem(request.status)
  return request.json()
}

export type AnalysisRequest = {
  ownerId: string
  item: VoiceItem
  purpose: Purpose
  language: VoiceLanguage
  attempt?: string
}

/** Called only after the user deliberately requests one operation on an already-kept clip. */
export async function analyze(storage: VoiceService, request: AnalysisRequest, signal: AbortSignal, beforeSend?: () => void) {
  const { ownerId, item, purpose, language } = request
  if (item.state !== "kept" || !item.bytes) throw new AnalysisIssue("Keep a recording first.")
  if (item.bytes > 24 * 1024 * 1024 || item.durationMs > 600_000) throw problem(413)
  if (item.analysisUntil !== undefined && item.analysisUntil <= Date.now()) {
    throw new AnalysisIssue("The analysis period ended. You can still save your own words.")
  }
  requireOwner(ownerId)
  const session = Schema.decodeUnknownSync(Session)(await send("/api/account", signal))
  if (session.user.id !== ownerId) throw problem(401)
  const available = Schema.decodeUnknownSync(Capabilities)(await send("/api/voice/status", signal))
  if (!available[purpose]) throw problem(503)
  const audio = await storage.audio(ownerId, item.id)
  const current = await storage.get(ownerId, item.id)
  if (current?.state !== "kept" || current.revision !== item.revision || audio.size !== item.bytes) {
    throw new AnalysisIssue("The recording changed. Reopen it before requesting analysis.")
  }
  requireOwner(ownerId)
  signal.throwIfAborted()
  beforeSend?.()
  const attempt = request.attempt ?? crypto.randomUUID()
  const identity = { "X-Somna-Owner": ownerId, "X-Somna-Recording": item.id, "X-Somna-Attempt": attempt }
  const response = Schema.decodeUnknownSync(ResponseBody)(await send("/api/voice/analyze", signal, {
    method: "POST",
    headers: {
      ...identity, "X-Somna-Mode": purpose, "X-Somna-Language": language,
      "X-Somna-Until": String(item.analysisUntil),
      "Content-Type": audio.type || item.mime
    },
    body: audio
  }).catch(async error => {
    if (signal.aborted || error instanceof AnalysisIssue) throw error
    // A lost response is not a new grant. Inspect only the attempt metadata.
    const receipt = await send("/api/voice/attempt", AbortSignal.timeout(5_000), {
      method: "POST", headers: identity
    }).catch(() => null)
    if (Schema.is(Schema.Struct({ outcome: Schema.Struct({ phase: Schema.Literal("completed") }) }))(receipt)) {
      throw new AnalysisIssue("Processing finished but the reply was lost. No result was saved or automatically requested again.")
    }
    throw new AnalysisIssue("Audio may have reached the server. No automatic retry was made.")
  }))
  signal.throwIfAborted()
  requireOwner(ownerId)
  const latest = await storage.get(ownerId, item.id)
  if (!latest || latest.state !== "kept" || !latest.chunks || latest.revision !== item.revision ||
      latest.analysisUntil === undefined || latest.analysisUntil <= Date.now()) {
    throw new AnalysisIssue("The recording changed or its suggestions expired. The result was discarded.")
  }
  signal.throwIfAborted()
  requireOwner(ownerId)
  if (purpose === "transcribe" ? response.tone !== null : response.transcript !== null) throw problem(422)
  const result = (purpose === "transcribe" ? response.transcript : response.tone)?.trim()
  if (!result) throw new AnalysisIssue(purpose === "tone"
    ? "No clear vocal feature was detected. You can keep this dream without a tone."
    : "No clear speech was detected. Try a language or write your own words.")
  return result
}
