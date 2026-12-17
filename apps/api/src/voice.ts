import { Context, Effect, Layer, Option, Schema } from "effect"
import { AnalysisBusy, AudioFailure, VoiceAnalysis, VoiceMode, demuxerFor } from "../../../packages/ai/src/index.ts"
import { VoiceLanguage } from "../../../packages/domain/src/voice.ts"
import { Accounts, type ServiceUnavailable } from "./accounts.ts"
import { ApiConfig } from "./config.ts"
import { jsonResponse } from "./http/headers.ts"

/** The largest recording accepted: a phone keeps far less than this for one dream. */
export const MAX_UPLOAD_BYTES = 24 * 1024 * 1024

export const VoiceErrorCode = Schema.Literals([
  "not_signed_in",
  "owner_mismatch",
  "invalid_origin",
  "method_not_allowed",
  "payload_too_large",
  "unsupported_media_type",
  "invalid_mode",
  "invalid_language",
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

export interface VoiceApiService {
  /** Answers `/api/voice/analyze` and `/api/voice/status`. */
  readonly handle: (request: Request, pathname: string) => Effect.Effect<Response, VoiceRejection | ServiceUnavailable>
}

/**
 * Voice analysis for the signed-in account on this device: one request is one
 * permission for one purpose. The audio is read here, handed to the local
 * tools, and kept nowhere.
 */
export class VoiceApi extends Context.Service<VoiceApi, VoiceApiService>()("somna.api.VoiceApi") {
  static readonly layer = Layer.effect(
    VoiceApi,
    Effect.gen(function* () {
      const accounts = yield* Accounts
      const analysis = yield* VoiceAnalysis
      const { origin } = yield* ApiConfig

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
      const readBody = Effect.fn("VoiceApi.readBody")(function* (request: Request) {
        if (Number(request.headers.get("Content-Length")) > MAX_UPLOAD_BYTES) {
          return yield* rejection(413, "payload_too_large")
        }
        const reader = request.body?.getReader()
        if (reader === undefined) return yield* rejection(422, "no_audio")
        const parts: Array<Uint8Array> = []
        let total = 0
        while (true) {
          const next = yield* Effect.tryPromise(() => reader.read()).pipe(
            Effect.mapError(() => rejection(422, "upload_failed"))
          )
          if (next.done === true) break
          total += next.value.byteLength
          if (total > MAX_UPLOAD_BYTES) {
            yield* Effect.promise(() => reader.cancel().catch(() => undefined))
            return yield* rejection(413, "payload_too_large")
          }
          parts.push(next.value)
        }
        if (total === 0) return yield* rejection(422, "no_audio")
        const audio = new Uint8Array(total)
        let offset = 0
        for (const part of parts) {
          audio.set(part, offset)
          offset += part.byteLength
        }
        return audio
      })

      const analyze = Effect.fn("VoiceApi.analyze")(function* (request: Request) {
        if (request.method !== "POST") return yield* rejection(405, "method_not_allowed")
        yield* sameOrigin(request, true)
        const account = yield* signedIn(request)
        // The recording must belong to the account that is signed in, as the client says it does.
        if (request.headers.get("X-Somna-Owner") !== account.user.id) return yield* rejection(403, "owner_mismatch")
        const askedMode = Schema.decodeUnknownOption(VoiceMode)(request.headers.get("X-Somna-Mode"))
        if (Option.isNone(askedMode)) return yield* rejection(422, "invalid_mode")
        const mode = askedMode.value
        const askedLanguage = Schema.decodeUnknownOption(VoiceLanguage)(request.headers.get("X-Somna-Language") ?? "auto")
        if (Option.isNone(askedLanguage)) return yield* rejection(422, "invalid_language")
        const language = askedLanguage.value
        const mime = request.headers.get("Content-Type") ?? ""
        if (demuxerFor(mime) === null) return yield* rejection(415, "unsupported_media_type")
        const audio = yield* readBody(request)
        const result = yield* analysis.analyze({ mode, language, audio, mime }).pipe(
          Effect.mapError((failure) => failureRejection(mode, failure))
        )
        return jsonResponse({ transcript: result.transcript, tone: result.tone }, 200)
      })

      const status = Effect.fn("VoiceApi.status")(function* (request: Request) {
        if (request.method !== "GET") return yield* rejection(405, "method_not_allowed")
        yield* sameOrigin(request, false)
        yield* signedIn(request)
        const available = yield* analysis.available
        return jsonResponse({ transcribe: available.transcribe, tone: available.tone }, 200)
      })

      return VoiceApi.of({
        handle: (request, pathname) =>
          pathname === "/api/voice/analyze" ? analyze(request) : pathname === "/api/voice/status" ? status(request) : Effect.succeed(jsonResponse({ error: "not_found" }, 404))
      })
    })
  )
}
