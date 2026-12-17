import { Context, Effect, Layer, Schema } from "effect"
import type { VoiceLanguage } from "../../domain/src/voice.ts"
import { MAX_DURATION_MS, AudioFailure } from "./decode.ts"
import { wavBytes, type Pcm } from "./pcm.ts"
import { isExecutable, isReadableFile, runTool } from "./tool.ts"

/** Ten minutes of speech on the small model stays well inside this. */
const TRANSCRIBE_TIMEOUT_MS = 240_000
const MAX_TEXT_BYTES = 160_000
// A short bilingual example biases automatic detection toward preserving language changes.
const context = "Vandaag is een mooie dag. Yesterday was a beautiful day."

const clean = (text: string): string => text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim()

export interface WhisperService {
  /** The words spoken, or null when nothing was recognised. Never a translation. */
  readonly transcribe: (pcm: Pcm, language: VoiceLanguage) => Effect.Effect<string | null, AudioFailure>
}

/**
 * The installed whisper-cli, multilingual, for English, Dutch or automatic
 * choice between them. It reads a WAV from stdin and writes plain text to
 * stdout: no file is written anywhere.
 */
export class Whisper extends Context.Service<Whisper, WhisperService>()("@somna/ai/Whisper") {
  static readonly layer = (options: { readonly binary: string; readonly model: string }) =>
    Layer.sync(Whisper, () => {
      const transcribe = Effect.fn("Whisper.transcribe")(function* (pcm: Pcm, language: VoiceLanguage) {
        if (!(yield* isExecutable(options.binary)) || !(yield* isReadableFile(options.model))) {
          return yield* new AudioFailure({ reason: "unavailable", tool: "whisper" })
        }
        // Avoid prompting the recogniser to invent words for an empty or silent capture.
        if (pcm.durationMs < 350 || !pcm.samples.some((sample) => Math.abs(sample) > 60)) return null
        const text = yield* runTool({
          // With stdin input, -otxt routes the output to stdout. Never enable translation.
          command: [options.binary, "-m", options.model, "-f", "-", "-otxt", "-np", "-nt", "-l", language,
            ...(language === "auto" ? ["--prompt", context] : [])],
          input: wavBytes(pcm),
          timeoutMs: TRANSCRIBE_TIMEOUT_MS,
          maxOutputBytes: MAX_TEXT_BYTES
        }).pipe(
          Effect.mapError((failure) =>
            new AudioFailure({
              reason: failure.reason === "timeout" ? "timeout" : "unavailable",
              tool: "whisper"
            })
          )
        )
        const transcript = clean(new TextDecoder().decode(text))
        return !transcript || transcript === context || /^\[.*\]$/.test(transcript) ? null : transcript
      })
      return Whisper.of({ transcribe })
    })
}
