import { Context, Effect, Layer, Schema } from "effect"
import type { VoiceLanguage } from "../../domain/src/voice.ts"
import { MAX_DURATION_MS, AudioFailure } from "./decode.ts"
import { usableSignal, wavBytes, type Pcm } from "./pcm.ts"
import { isExecutable, isReadableFile, runTool } from "./tool.ts"

/** Ten minutes of speech on the small model stays well inside this. */
const TRANSCRIBE_TIMEOUT_MS = 240_000
const RETRY_TIMEOUT_MS = 3000
const MAX_TEXT_BYTES = 160_000
// A short bilingual example biases automatic detection toward preserving language changes.
const context = "Vandaag is een mooie dag. Yesterday was a beautiful day."
const mixedContext = "I switch between Dutch and English. Ik wissel tussen Engels en Nederlands."
const QUIET_PEAK = 4096 // -18 dBFS
const tokens = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

// A single language decision for the entire clip can skip a later language.
// In auto mode, re-detect between phrases. Never split inside continuous speech.
function phrases(pcm: Pcm): Pcm[] {
  const { samples, sampleRate } = pcm
  const frame = sampleRate / 50
  const target = Math.max(8 * sampleRate, samples.length / 24)
  const minimum = 3.5 * sampleRate
  // A bilingual take can be shorter than the usual 8-second target. A
  // sustained pause still separates useful phrases, even in a live frame.
  const phrase = Math.max(1.75 * sampleRate, samples.length / 36)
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
      const decode = Effect.fn("Whisper.decode")(function* (
        pcm: Pcm, language: VoiceLanguage, prompt: string, gain = 1, timeoutMs = TRANSCRIBE_TIMEOUT_MS
      ) {
        const text = yield* runTool({
          // With stdin input, -otxt routes the output to stdout. Never enable translation.
          command: [options.binary, "-m", options.model, "-f", "-", "-otxt", "-np", "-nt", "-l", language,
            ...(language === "auto" ? ["--prompt", prompt] : [])],
          input: wavBytes(pcm, gain),
          timeoutMs,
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
        if (language === "auto" && transcript === prompt) return null
        return !transcript || /^(?:\[[^\]]*\]|\([^)]*\))$/.test(transcript) ? null : transcript
      })
      const readPhrase = Effect.fn("Whisper.readPhrase")(function* (
        pcm: Pcm, language: VoiceLanguage, single: boolean
      ) {
        if (pcm.durationMs < 350) return null
        const signal = usableSignal(pcm)
        if (!signal) return null
        const quiet = signal.peak <= QUIET_PEAK
        const text = yield* decode(pcm, language, quiet ? mixedContext : context)
        if (!text || language !== "auto" || quiet || !single || pcm.durationMs > 8000 || signal.activeMs < 3000) return text

        // Short mixed recordings sometimes lose an entire clause. Only try a
        // quieter copy when the first pass has unusually few words for the
        // amount of sound. Keep the first pass unless the second preserves
        // every word as a prefix or suffix and adds at least two more.
        const first = tokens(text)
        if (first.length < 3 || first.length > signal.activeMs * 2.2 / 1000) return text
        const extended = yield* decode(pcm, language, mixedContext, QUIET_PEAK / signal.peak, RETRY_TIMEOUT_MS)
          .pipe(Effect.catch(() => Effect.succeed(null)))
        if (!extended) return text
        const second = tokens(extended)
        const extra = second.length - first.length
        if (extra < 2) return text
        const preservesWords = first.every((word, i) => word === second[i]) ||
          first.every((word, i) => word === second[i + extra])
        return preservesWords ? extended : text
      })
      const transcribe = Effect.fn("Whisper.transcribe")(function* (pcm: Pcm, language: VoiceLanguage) {
        if (!(yield* isExecutable(options.binary)) || !(yield* isReadableFile(options.model))) {
          return yield* new AudioFailure({ reason: "unavailable", tool: "whisper" })
        }
        const segments = language === "auto" ? phrases(pcm) : [pcm]
        const words = yield* Effect.forEach(segments, (segment) => readPhrase(segment, language, segments.length === 1))
        return words.filter(Boolean).join(" ") || null
      })
      return Whisper.of({ transcribe })
    })
}
