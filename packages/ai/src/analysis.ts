import { Context, Effect, Layer, Option, Schema, Semaphore } from "effect"
import type { VoiceLanguage } from "../../domain/src/voice.ts"
import { describeTone } from "./acoustics.ts"
import { AudioDecoder, AudioFailure, type AudioInput } from "./decode.ts"
import { isExecutable, isReadableFile } from "./tool.ts"
import { Whisper } from "./whisper.ts"

/** Each mode is its own permission: tone never reaches the speech recogniser, transcribe never measures the voice. */
export const VoiceMode = Schema.Literals(["transcribe", "tone"])
export type VoiceMode = typeof VoiceMode.Type

/** How many recordings are worked on at once; a further one is refused, not queued. */
export const MAX_CONCURRENT = 2

export class AnalysisBusy extends Schema.TaggedError<AnalysisBusy>()("AnalysisBusy", {}) {}

export interface VoiceInput extends AudioInput {
  readonly mode: VoiceMode
  readonly language: VoiceLanguage
}

/** Exactly one field is set, and only the one the request asked for. */
export interface VoiceResult {
  readonly transcript: string | null
  readonly tone: string | null
}

export interface VoiceAvailability {
  readonly transcribe: boolean
  readonly tone: boolean
}

export interface VoiceAnalysisService {
  readonly analyze: (input: VoiceInput) => Effect.Effect<VoiceResult, AudioFailure | AnalysisBusy>
  /** Whether this machine can do each kind of analysis right now. Says nothing about where anything is. */
  readonly available: Effect.Effect<VoiceAvailability>
}

export interface VoiceTools {
  readonly ffmpeg: string
  readonly whisper: string
  readonly model: string
}

/**
 * Local analysis of one recording with this machine's own tools. Nothing
 * leaves the process except pipes to those tools.
 */
export class VoiceAnalysis extends Context.Service<VoiceAnalysis, VoiceAnalysisService>()("@somna/ai/VoiceAnalysis") {
  static readonly layer = (tools: VoiceTools) =>
    Layer.effect(
      VoiceAnalysis,
      Effect.gen(function* () {
        const decoder = yield* AudioDecoder
        const whisper = yield* Whisper
        const gate = yield* Semaphore.make(MAX_CONCURRENT)

        const analyze = Effect.fn("VoiceAnalysis.analyze")(function* (input: VoiceInput) {
          const result = yield* Effect.gen(function* () {
            const pcm = yield* decoder.decode(input)
            if (input.mode === "tone") return { transcript: null, tone: describeTone(pcm) }
            const transcript = yield* whisper.transcribe(pcm, input.language)
            return { transcript, tone: null }
          }).pipe(gate.withPermitsIfAvailable(1))
          if (Option.isNone(result)) return yield* new AnalysisBusy()
          return result.value
        })

        const available = Effect.gen(function* () {
          const tone = yield* isExecutable(tools.ffmpeg)
          const transcribe = tone &&
            (yield* isExecutable(tools.whisper)) &&
            (yield* isReadableFile(tools.model))
          return { transcribe, tone }
        })

        return VoiceAnalysis.of({ analyze, available })
      })
    ).pipe(
      Layer.provide(Whisper.layer({ binary: tools.whisper, model: tools.model })),
      Layer.provide(AudioDecoder.layer({ ffmpeg: tools.ffmpeg }))
    )
}
