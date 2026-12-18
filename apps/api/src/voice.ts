import { Context, Effect, Layer, Option, Schema } from "effect"
import { AnalysisBusy, AudioFailure, VoiceAnalysis, VoiceMode, demuxerFor, type VoiceInput } from "../../../packages/ai/src/index.ts"
import { createHash } from "node:crypto"
import { VOICE_CONSENT, voiceRecipient } from "../../../packages/domain/src/processing.ts"
import { VoiceLanguage } from "../../../packages/domain/src/voice.ts"
import { Auth } from "../../../packages/auth/src/index.ts"
import { Database } from "../../../packages/database/server/index.ts"
import { voiceJobs } from "./jobs/claims.ts"
import { Accounts, type ServiceUnavailable } from "./accounts.ts"
import { ApiConfig } from "./config.ts"
import { jsonResponse } from "./http/headers.ts"

/** The largest recording accepted: a phone keeps far less than this for one dream. */
export const MAX_UPLOAD_BYTES = 24 * 1024 * 1024
const isRecording = Schema.is(Schema.String.check(Schema.isUUID(4)))

export const VoiceErrorCode = Schema.Literals([
  "not_signed_in",
  "owner_mismatch",
  "invalid_origin",
  "method_not_allowed",
  "payload_too_large",
  "unsupported_media_type",
  "invalid_mode",
  "invalid_language",
  "invalid_live_attempt",
  "stale_consent",
  "no_audio",
  "upload_failed",
  "too_long",
  "undecodable",
  "transcribe_unavailable",
  "tone_unavailable",
  "busy",
  "timeout"
])
export type VoiceErrorCode = typeof VoiceErrorCode.Type

/** A refusal the client can act on. The code is fixed text and never describes the audio. */
export class VoiceRejection extends Schema.TaggedError<VoiceRejection>()("VoiceRejection", {
  status: Schema.Literals([401, 403, 405, 413, 415, 422, 503, 504]),
  code: VoiceErrorCode
}) {}

const rejection = (status: typeof VoiceRejection.Type["status"], code: VoiceErrorCode) => new VoiceRejection({ status, code })

/** The HTTP meaning of a failed analysis, in the mode that was asked for. */
const failureRejection = (mode: VoiceMode, failure: AudioFailure | AnalysisBusy): VoiceRejection => {
  if (failure._tag === "AnalysisBusy") return rejection(503, "busy")
  switch (failure.reason) {
    case "unsupported":
      return rejection(415, "unsupported_media_type")
    case "too_long":
      return rejection(422, "too_long")
    case "undecodable":
      return rejection(422, "undecodable")
    case "timeout":
      return rejection(504, "timeout")
    case "unavailable":
      return rejection(503, mode === "transcribe" ? "transcribe_unavailable" : "tone_unavailable")
  }
}

export type VoiceGeneration = { transfer: string; sha256: string; until: number }
type Source = (owner: string, recording: string, commit?: (generation: VoiceGeneration) => Promise<boolean>) => Promise<VoiceGeneration | null>
export interface VoiceApiService {
  readonly halt: (owner: string, recording: string) => Promise<void>
  readonly bindSource: (lookup: Source) => void
  /** One-shot requests and separately authorized foreground transcription. */
  readonly handle: (request: Request, pathname: string) => Effect.Effect<Response, VoiceRejection | ServiceUnavailable>
}

/**
 * Voice analysis for the signed-in account on this device: one request is one
 * permission for one purpose. The audio is read here, handed to the local
 * tools, and never written to the journal by this endpoint.
 */
export class VoiceApi extends Context.Service<VoiceApi, VoiceApiService>()("somna.api.VoiceApi") {
  static readonly layer = Layer.effect(
    VoiceApi,
    Effect.gen(function* () {
      const accounts = yield* Accounts
      const analysis = yield* VoiceAnalysis
      const { origin } = yield* ApiConfig
      const auth = yield* Auth
      let source: Source = async () => null
      const active = new Map<string, AbortController>()
      const jobs = voiceJobs((yield* Database).kysely)
      yield* Effect.tryPromise(jobs.sweep)
      yield* Effect.acquireRelease(
        Effect.sync(() => setInterval(() => { void jobs.sweep().catch(() => undefined) }, 60_000)),
        timer => Effect.sync(() => clearInterval(timer))
      )
      const ledger = <A>(work: () => Promise<A>) => Effect.tryPromise({
        try: work, catch: () => rejection(503, "busy")
      })

      const signedIn = Effect.fn("VoiceApi.signedIn")(function* (request: Request) {
        return yield* accounts.current(request.headers).pipe(
          Effect.mapError((error) =>
            error._tag === "NotSignedIn" ? rejection(401, "not_signed_in") : error
          )
        )
      })

      /** Browsers name the origin of every POST; a GET without one is judged by its fetch-site label. */
      const sameOrigin = Effect.fn("VoiceApi.sameOrigin")(function* (request: Request, required: boolean) {
        const site = request.headers.get("Sec-Fetch-Site")
        if (site !== null && site !== "same-origin" && site !== "none") return yield* rejection(403, "invalid_origin")
        const source = request.headers.get("Origin")
        if (source === null) {
          if (required) return yield* rejection(403, "invalid_origin")
          return
        }
        if (source !== origin) return yield* rejection(403, "invalid_origin")
      })

      /** The body up to the limit; one byte more is refused and the rest is not read. */
      const readBody = Effect.fn("VoiceApi.readBody")(function* (request: Request, limit: number, signal: AbortSignal) {
        if (Number(request.headers.get("Content-Length")) > limit) {
          return yield* rejection(413, "payload_too_large")
        }
        const reader = request.body?.getReader()
        if (reader === undefined) return yield* rejection(422, "no_audio")
        const cancel = () => { void reader.cancel().catch(() => undefined) }
        if (signal.aborted) {
          cancel()
          return yield* rejection(403, "stale_consent")
        }
        signal.addEventListener("abort", cancel, { once: true })
        const parts: Array<Uint8Array> = []
        let total = 0
        while (true) {
          const next = yield* Effect.tryPromise(() => reader.read()).pipe(
            Effect.mapError(() => rejection(422, "upload_failed"))
          )
          if (next.done === true) break
          total += next.value.byteLength
          if (total > limit) {
            yield* Effect.promise(() => reader.cancel().catch(() => undefined))
            return yield* rejection(413, "payload_too_large")
          }
          parts.push(next.value)
        }
        signal.removeEventListener("abort", cancel)
        if (signal.aborted) return yield* rejection(403, "stale_consent")
        if (total === 0) return yield* rejection(422, "no_audio")
        const audio = new Uint8Array(total)
        let offset = 0
        for (const part of parts) {
          audio.set(part, offset)
          offset += part.byteLength
        }
        return audio
      })

      const authorize = Effect.fn("VoiceApi.authorize")(function* (request: Request) {
        if (request.method !== "POST") return yield* rejection(405, "method_not_allowed")
        yield* sameOrigin(request, true)
        const account = yield* signedIn(request)
        // The recording must belong to the account that is signed in, as the client says it does.
        if (request.headers.get("X-Somna-Owner") !== account.user.id) return yield* rejection(403, "owner_mismatch")
        return account.user.id
      })

      const principal = Effect.fn("VoiceApi.principal")(function* (request: Request) {
        const session = yield* auth.session(request.headers).pipe(Effect.mapError(() => rejection(503, "busy")))
        if (!session || session.user.id !== request.headers.get("X-Somna-Owner")) return yield* rejection(401, "not_signed_in")
        return { owner: session.user.id, session: session.sessionId }
      })

      const savedClaim = (request: Request, purpose: VoiceMode) => {
        const recording = request.headers.get("X-Somna-Recording") ?? ""
        const attempt = request.headers.get("X-Somna-Attempt") ?? ""
        const generation = request.headers.get("X-Somna-Generation") ?? ""
        const recipient = request.headers.get("X-Somna-Recipient")
        const consent = request.headers.get("X-Somna-Consent")
        const expires_at = Number(request.headers.get("X-Somna-Until"))
        if (!isRecording(recording) || !isRecording(attempt) || !isRecording(generation) ||
            !Number.isSafeInteger(expires_at) || expires_at <= Date.now() ||
            consent !== VOICE_CONSENT || recipient !== voiceRecipient(origin, purpose)) return null
        return { recording, attempt, generation, consent, recipient, expires_at, sequence: -1, purpose }
      }

      const cancel = Effect.fn("VoiceApi.cancel")(function* (request: Request) {
        yield* authorize(request)
        const who = yield* principal(request)
        const mode = request.headers.get("X-Somna-Mode")
        if (!Schema.is(VoiceMode)(mode)) return yield* rejection(422, "invalid_mode")
        const claim = savedClaim(request, mode)
        if (!claim) return yield* rejection(403, "stale_consent")
        const withdrawn = yield* ledger(() => jobs.withdraw(who, claim))
        if (withdrawn) active.get(who.owner + ":" + claim.attempt)?.abort()
        return jsonResponse({ withdrawn }, 200)
      })

      // Reserve before reading the audio. Once dispatch is possible, never
      // repeat it automatically, even if the worker vanishes without a reply.
      const dispatch = Effect.fn("VoiceApi.dispatch")(function* (request: Request, input: Omit<VoiceInput, "audio">,
        sequence = -1, current: () => boolean = () => !request.signal.aborted, live?: { until: number; attempt: string }) {
        const who = yield* principal(request)
        const recording = request.headers.get("X-Somna-Recording") ?? ""
        const attempt = live?.attempt ?? request.headers.get("X-Somna-Attempt") ?? ""
        if (!isRecording(recording) || !isRecording(attempt)) return yield* rejection(403, "invalid_live_attempt")
        const claim = sequence === -1 ? savedClaim(request, input.mode) : {
          recording, attempt, sequence, purpose: input.mode, generation: null,
          recipient: voiceRecipient(origin, input.mode), consent: VOICE_CONSENT,
          expires_at: live?.until ?? 0
        }
        if (!claim) return yield* rejection(403, "stale_consent")
        const initial = sequence === -1 ? yield* ledger(() => source(who.owner, recording)) : null
        if (sequence === -1 && (!initial || initial.transfer !== claim.generation || initial.until < claim.expires_at)) {
          return yield* rejection(403, "stale_consent")
        }
        const id = who.owner + ":" + attempt
        const controller = new AbortController()
        const interrupt = () => controller.abort()
        // Check the generation and commit the job transition in the same
        // serialized journal turn. Never hold it while reading or decoding.
        const transition = (commit: typeof jobs.dispatch) => ledger(async () => {
          const allowed = () => current() && !controller.signal.aborted
          if (!allowed()) return false
          if (sequence !== -1) return commit(who, claim)
          return !!await source(who.owner, recording, async generation =>
            allowed() && generation.transfer === claim.generation && generation.until >= claim.expires_at &&
            generation.sha256 === initial?.sha256 && await commit(who, claim))
        })
        let timeout: ReturnType<typeof setTimeout> | undefined
        return yield* Effect.acquireUseRelease(
          ledger(() => jobs.reserve(who, claim)),
          reserved => Effect.gen(function* () {
            if (!reserved) return yield* rejection(403, "invalid_live_attempt")
            const remaining = claim.expires_at - Date.now()
            if (remaining <= 0) return yield* rejection(403, "stale_consent")
            if (remaining < 255_000) timeout = setTimeout(() => controller.abort(), remaining)
            if (sequence === -1) active.set(id, controller)
            // A wipe stops this worker by recording, not only by attempt.
            jobs.watch(who.owner, recording, interrupt)
            const audio = yield* readBody(request, sequence === -1 ? MAX_UPLOAD_BYTES : 1024 * 1024, controller.signal)
            if (initial && createHash("sha256").update(audio).digest("hex") !== initial.sha256) return yield* rejection(403, "stale_consent")
            const latest = yield* principal(request)
            if (latest.session !== who.session || !current() || !(yield* transition(jobs.dispatch)) || !current()) {
              return yield* rejection(403, "invalid_live_attempt")
            }
            const withdrawn = Effect.callback<never, VoiceRejection>(resume => {
              const stop = () => resume(rejection(403, "stale_consent"))
              if (controller.signal.aborted) return stop()
              controller.signal.addEventListener("abort", stop, { once: true })
              return Effect.sync(() => controller.signal.removeEventListener("abort", stop))
            })
            if (controller.signal.aborted) return yield* rejection(403, "stale_consent")
            const result = yield* analysis.analyze({ ...input, audio }).pipe(
              Effect.mapError(failure => failureRejection(input.mode, failure)), Effect.raceFirst(withdrawn)
            )
            const after = yield* principal(request)
            if (after.session !== who.session || !current() || !(yield* transition(jobs.complete))) {
              return yield* rejection(403, "invalid_live_attempt")
            }
            return result
          }),
          reserved => reserved ? Effect.promise(async () => {
            clearTimeout(timeout)
            if (active.get(id) === controller) active.delete(id)
            jobs.forget(who.owner, recording, interrupt)
            await jobs.release(who, claim).catch(() => undefined)
          }) : Effect.void
        )
      })

      const receipt = Effect.fn("VoiceApi.receipt")(function* (request: Request) {
        const owner = yield* authorize(request)
        const recording = request.headers.get("X-Somna-Recording") ?? ""
        const attempt = request.headers.get("X-Somna-Attempt") ?? ""
        const sequence = Number(request.headers.get("X-Somna-Sequence") ?? -1)
        if (!isRecording(recording) || !isRecording(attempt) || !Number.isSafeInteger(sequence)) return yield* rejection(403, "invalid_live_attempt")
        const outcome = yield* ledger(() => jobs.receipt(owner, recording, attempt, sequence))
        return jsonResponse({ outcome }, 200)
      })

      const analyze = Effect.fn("VoiceApi.analyze")(function* (request: Request) {
        yield* authorize(request)
        const askedMode = Schema.decodeUnknownOption(VoiceMode)(request.headers.get("X-Somna-Mode"))
        if (Option.isNone(askedMode)) return yield* rejection(422, "invalid_mode")
        const mode = askedMode.value
        const askedLanguage = Schema.decodeUnknownOption(VoiceLanguage)(request.headers.get("X-Somna-Language") ?? "auto")
        if (Option.isNone(askedLanguage)) return yield* rejection(422, "invalid_language")
        const language = askedLanguage.value
        const mime = request.headers.get("Content-Type") ?? ""
        if (demuxerFor(mime) === null) return yield* rejection(415, "unsupported_media_type")
        const result = yield* dispatch(request, { mode, language, mime })
        yield* authorize(request)
        return jsonResponse({ transcript: result.transcript, tone: result.tone }, 200)
      })

      // These short-lived grants hold no sound or transcript.
      // A missed frame, timeout or lost connection requires another explicit start.
      const grants = new Map<string, {
        ownerId: string, session: string, recording: string, attempt: string, until: number, deadline: number, next: number, busy: boolean,
        cancel: AbortController, timer: ReturnType<typeof setTimeout>, stop: () => void
      }>()
      const end = (token: string) => {
        const grant = grants.get(token)
        if (!grant) return
        grants.delete(token)
        clearTimeout(grant.timer)
        jobs.forget(grant.ownerId, grant.recording, grant.stop)
        grant.cancel.abort()
      }
      const expire = (token: string, remaining = 25_000) => setTimeout(() => end(token), Math.min(25_000, remaining))
      const live = Effect.fn("VoiceApi.live")(function* (request: Request, path: string) {
        const ownerId = yield* authorize(request)
        const recording = request.headers.get("X-Somna-Recording") ?? ""
        if (!isRecording(recording) || request.headers.get("X-Somna-Mode") !== "transcribe") {
          return yield* rejection(403, "invalid_live_attempt")
        }
        const { session } = yield* principal(request)
        if (path === "/api/voice/live/start") {
          if (request.headers.get("X-Somna-Consent") !== VOICE_CONSENT ||
              request.headers.get("X-Somna-Recipient") !== voiceRecipient(origin, "transcribe")) {
            return yield* rejection(403, "stale_consent")
          }
          if (!(yield* analysis.available).transcribe) return yield* rejection(503, "transcribe_unavailable")
          if (grants.size >= 32) return yield* rejection(503, "busy")
          const until = Math.min(yield* ledger(() => jobs.cutoff(ownerId, recording)),
            Number(request.headers.get("X-Somna-Until") ?? Infinity))
          if (!Number.isSafeInteger(until) || until <= Date.now()) return yield* rejection(403, "stale_consent")
          // The receipt identifier is safe to keep after the grant is closed.
          // It never authorizes a frame or appears in place of the bearer token.
          for (const [prior, held] of grants) {
            if (held.ownerId === ownerId && held.recording === recording) end(prior)
          }
          const attempt = crypto.randomUUID()
          const token = crypto.randomUUID()
          // A wipe of the recording ends the grant so no further frame is reserved.
          const grant = {
            ownerId, session, recording, attempt, until, deadline: Math.min(until, Date.now() + 600_000), next: 0, busy: false,
            cancel: new AbortController(), timer: expire(token), stop: () => end(token)
          }
          grants.set(token, grant)
          jobs.watch(ownerId, recording, grant.stop)
          return jsonResponse({ token, attempt, until }, 200)
        }
        const token = request.headers.get("X-Somna-Attempt") ?? ""
        const grant = grants.get(token)
        if (!grant || grant.ownerId !== ownerId || grant.session !== session || grant.recording !== recording) {
          return yield* rejection(403, "invalid_live_attempt")
        }
        if (path === "/api/voice/live/end") {
          end(token)
          return jsonResponse({ closed: true, frames: grant.next }, 200)
        }
        const current = () => grants.get(token) === grant && Date.now() < grant.deadline && !request.signal.aborted
        if (path !== "/api/voice/live/frame" || !current() || grant.busy ||
          request.headers.get("X-Somna-Sequence") !== String(grant.next)) {
          return yield* rejection(403, "invalid_live_attempt")
        }
        const mime = request.headers.get("Content-Type") ?? ""
        if (demuxerFor(mime) === null) return yield* rejection(415, "unsupported_media_type")
        grant.busy = true
        const sequence = grant.next++
        clearTimeout(grant.timer)
        grant.timer = expire(token, grant.deadline - Date.now())
        if (!current()) return yield* rejection(403, "invalid_live_attempt")
        const ended = Effect.callback<never, VoiceRejection>(resume => {
          const stop = () => resume(rejection(403, "invalid_live_attempt"))
          if (!current()) return stop()
          grant.cancel.signal.addEventListener("abort", stop, { once: true })
          return Effect.sync(() => grant.cancel.signal.removeEventListener("abort", stop))
        })
        const result = yield* dispatch(request, { mode: "transcribe", language: "auto", mime }, sequence, current, grant)
          .pipe(Effect.raceFirst(ended))
        yield* authorize(request)
        if (!current()) return yield* rejection(403, "invalid_live_attempt")
        grant.busy = false
        return jsonResponse({ sequence, transcript: result.transcript }, 200)
      })

      const status = Effect.fn("VoiceApi.status")(function* (request: Request) {
        if (request.method !== "GET") return yield* rejection(405, "method_not_allowed")
        yield* sameOrigin(request, false)
        yield* signedIn(request)
        const available = yield* analysis.available
        return jsonResponse({ transcribe: available.transcribe, tone: available.tone, consent: VOICE_CONSENT,
          recipients: { transcribe: voiceRecipient(origin, "transcribe"), tone: voiceRecipient(origin, "tone") } }, 200)
      })

      return VoiceApi.of({
        halt: jobs.halt,
        bindSource: lookup => { source = lookup },
        handle: (request, pathname) => {
          if (pathname === "/api/voice/cancel") return cancel(request)
          if (pathname === "/api/voice/attempt") return receipt(request)
          if (pathname === "/api/voice/analyze") return analyze(request)
          if (pathname === "/api/voice/status") return status(request)
          if (pathname.startsWith("/api/voice/live/")) return live(request, pathname)
          return Effect.succeed(jsonResponse({ error: "not_found" }, 404))
        }
      })
    })
  )
}
