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

// A single language decision for the entire clip can skip a later language.
// In auto mode, re-detect between phrases. Never split inside continuous speech.
function phrases(pcm: Pcm): Pcm[] {
  const { samples, sampleRate } = pcm
  const frame = sampleRate / 50
  const target = Math.max(8 * sampleRate, samples.length / 24)
  const minimum = 3.5 * sampleRate
  // A bilingual take can be shorter than the usual 8-second target. A
  // sustained pause still separates useful phrases, even in a live frame.
  const phrase = Math.max(2.4 * sampleRate, samples.length / 36)
  if (samples.length < 2 * phrase) return [pcm]
  const gaps: number[] = []
  const pauses: number[] = []
  let start = -1
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let energy = 0
    for (let j = i; j < i + frame; j++) energy += samples[j] ** 2
    if (energy < frame * 90 ** 2) {
      if (start < 0) start = i
    } else if (start >= 0) {
      const midpoint = Math.round((i + start) / 2)
      if (i - start >= 10 * frame) gaps.push(midpoint)
      if (i - start >= 28 * frame) pauses.push(midpoint)
      start = -1
    }
  }
  const pieces: Pcm[] = []
  const slice = (from: number, to: number) => ({
    samples: samples.subarray(from, to), sampleRate, durationMs: (to - from) * 1000 / sampleRate
  })
  let offset = 0
  while (samples.length - offset >= 2 * phrase && pieces.length < 23) {
    const goal = offset + target
    const pause = pauses.find(at => at >= offset + phrase && at <= samples.length - phrase && at <= goal + minimum)
    if (pause !== undefined) {
      pieces.push(slice(offset, pause))
      offset = pause
      continue
    }
    if (samples.length - offset < target + minimum) break
    let best = -1
    for (const gap of gaps) {
      if (gap < offset + minimum || gap > samples.length - minimum) continue
      if (best < 0 || Math.abs(gap - goal) < Math.abs(best - goal)) best = gap
      if (gap >= goal) break
    }
    if (best < 0) break
    pieces.push(slice(offset, best))
    offset = best
  }
  pieces.push(slice(offset, samples.length))
  return pieces
}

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
      const readPhrase = Effect.fn("Whisper.readPhrase")(function* (pcm: Pcm, language: VoiceLanguage) {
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
      const transcribe = Effect.fn("Whisper.transcribe")(function* (pcm: Pcm, language: VoiceLanguage) {
        if (!(yield* isExecutable(options.binary)) || !(yield* isReadableFile(options.model))) {
          return yield* new AudioFailure({ reason: "unavailable", tool: "whisper" })
        }
        const segments = language === "auto" ? phrases(pcm) : [pcm]
        const words = yield* Effect.forEach(segments, (segment) => readPhrase(segment, language))
        return words.filter(Boolean).join(" ") || null
      })
      return Whisper.of({ transcribe })
    })
}
