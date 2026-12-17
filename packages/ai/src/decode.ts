import { Context, Effect, Layer, Schema } from "effect"
import { SAMPLE_RATE, pcmFromBytes, type Pcm } from "./pcm.ts"
import { isExecutable, runTool } from "./tool.ts"

/** A recording longer than this is refused rather than cut short without saying so. */
export const MAX_DURATION_MS = 10 * 60 * 1000
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000
export const MAX_PCM_BYTES = MAX_DURATION_MS * BYTES_PER_MS
const DECODE_TIMEOUT_MS = 60_000

export const AudioFailureReason = Schema.Literals(["unsupported", "unavailable", "undecodable", "too_long", "timeout"])
export type AudioFailureReason = typeof AudioFailureReason.Type

export class AudioFailure extends Schema.TaggedError<AudioFailure>()("AudioFailure", {
  reason: AudioFailureReason,
  tool: Schema.optionalKey(Schema.String)
}) {}

export interface AudioInput {
  readonly audio: Uint8Array
  /** The request's Content-Type, parameters included. */
  readonly mime: string
}

/**
 * The demuxer ffmpeg is told to use for an accepted audio type. Anything else
 * is refused before any byte is decoded.
 */
export const demuxerFor = (mime: string): string | null => {
  const essence = mime.split(";")[0]?.trim().toLowerCase()
  switch (essence) {
    case "audio/webm":
      return "matroska"
    case "audio/mp4":
    case "audio/x-m4a":
      return "mov"
    case "audio/ogg":
      return "ogg"
    case "audio/wav":
    case "audio/x-wav":
      return "wav"
    default:
      return null
  }
}

export interface AudioDecoderService {
  readonly decode: (input: AudioInput) => Effect.Effect<Pcm, AudioFailure>
}

/**
 * Turns uploaded audio into mono 16 kHz PCM with the installed ffmpeg. The
 * bytes only ever travel through pipes, the demuxer is named instead of
 * probed, and only the pipe protocol is allowed, so the input can refer to no
 * file, address or nested playlist. Output is bounded at the duration cap.
 */
export class AudioDecoder extends Context.Service<AudioDecoder, AudioDecoderService>()("@somna/ai/AudioDecoder") {
  static readonly layer = (options: { readonly ffmpeg: string }) =>
    Layer.sync(AudioDecoder, () => {
      const decode = Effect.fn("AudioDecoder.decode")(function* (input: AudioInput) {
        const demuxer = demuxerFor(input.mime)
        if (demuxer === null) return yield* new AudioFailure({ reason: "unsupported" })
        if (!(yield* isExecutable(options.ffmpeg))) return yield* new AudioFailure({ reason: "unavailable", tool: "ffmpeg" })

        const bytes = yield* runTool({
          command: [
            options.ffmpeg, "-hide_banner", "-loglevel", "error",
            "-protocol_whitelist", "pipe",
            "-f", demuxer, "-i", "pipe:0",
            "-map", "0:a:0", "-vn", "-sn", "-dn",
            "-ac", "1", "-ar", String(SAMPLE_RATE), "-sample_fmt", "s16",
            // One second past the cap tells an over-long recording from one exactly at it.
            "-t", String(MAX_DURATION_MS / 1000 + 1),
            "-f", "s16le", "pipe:1"
          ],
          input: input.audio,
          timeoutMs: DECODE_TIMEOUT_MS,
          maxOutputBytes: Math.ceil(MAX_PCM_BYTES + BYTES_PER_MS * 1000)
        }).pipe(
          Effect.mapError((failure) =>
            new AudioFailure({ reason: failure.reason === "timeout" ? "timeout" : "undecodable", tool: "ffmpeg" })
          )
        )
        if (bytes.byteLength > MAX_PCM_BYTES) return yield* new AudioFailure({ reason: "too_long", tool: "ffmpeg" })
        return pcmFromBytes(bytes)
      })
      return AudioDecoder.of({ decode })
    })
}
