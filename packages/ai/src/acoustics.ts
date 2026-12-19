import { usableSignal, type Pcm } from "./pcm.ts"

/** 20 ms frames every 10 ms: fine enough for pauses, cheap on a phone-length clip. */
const FRAME = 320
const HOP = 160
const STEP_MS = 10
/** Shorter gaps are the natural space between words, not pauses. */
const MIN_PAUSE_MS = 400
const QUIET_DB = -32
const FULL_SCALE = 32768

export interface AcousticFeatures {
  readonly signalMs: number
  readonly pauseRatio: number
  readonly longestPauseMs: number
  readonly levelSpreadDb: number
  readonly quietShare: number
  readonly clippingShare: number
  readonly peakDb: number
}

const decibels = (rms: number): number => 20 * Math.log10(rms + 1e-9)

/** What the sound itself did, measured from the samples. No word is read and nothing is inferred from meaning. */
export const measure = (pcm: Pcm): AcousticFeatures => {
  const { samples } = pcm
  const levels: Array<number> = []
  let peak = -Infinity
  let clipped = 0
  for (let start = 0; start + FRAME <= samples.length; start += HOP) {
    let energy = 0
    for (let index = start; index < start + FRAME; index++) {
      const sample = samples[index]
      energy += sample * sample
      if (sample >= 32111 || sample <= -32111) clipped++
    }
    const level = decibels(Math.sqrt(energy / FRAME) / FULL_SCALE)
    levels.push(level)
    if (level > peak) peak = level
  }
  const clippingShare = samples.length === 0 ? 0 : clipped / (samples.length * (FRAME / HOP))

  // Frames well under the loudest moment count as silence; the floor keeps hiss from becoming "sound".
  const threshold = Math.max(peak - 30, -50)
  const first = levels.findIndex((level) => level > threshold)
  const last = levels.findLastIndex((level) => level > threshold)
  if (first === -1) {
    return { signalMs: 0, pauseRatio: 0, longestPauseMs: 0, levelSpreadDb: 0, quietShare: 0, clippingShare, peakDb: peak }
  }

  let signalMs = 0
  let pauseMs = 0
  let longestPauseMs = 0
  let gapMs = 0
  let sum = 0
  let sumOfSquares = 0
  let quiet = 0
  let voiced = 0
  for (let index = first; index <= last; index++) {
    const level = levels[index]
    if (level > threshold) {
      signalMs += STEP_MS
      if (gapMs >= MIN_PAUSE_MS) {
        pauseMs += gapMs
        if (gapMs > longestPauseMs) longestPauseMs = gapMs
      }
      gapMs = 0
      voiced++
      sum += level
      sumOfSquares += level * level
      if (level < QUIET_DB) quiet++
    } else {
      gapMs += STEP_MS
    }
  }
  const mean = sum / Math.max(voiced, 1)
  return {
    signalMs,
    pauseRatio: pauseMs / Math.max(signalMs + pauseMs, 1),
    longestPauseMs,
    levelSpreadDb: Math.sqrt(Math.max(sumOfSquares / Math.max(voiced, 1) - mean * mean, 0)),
    quietShare: quiet / Math.max(voiced, 1),
    clippingShare,
    peakDb: peak
  }
}

/**
 * A short, plain description of how the voice sounded. It says nothing about
 * mood or meaning, and it is withheld when the clip is too short, silent or
 * distorted for the measurements to mean anything.
 */
export const describeTone = (pcm: Pcm): string | null => {
  if (pcm.durationMs < 2000 || usableSignal(pcm) === null) return null
  const features = measure(pcm)
  if (features.signalMs < 1500 || features.peakDb < -45 || features.clippingShare > 0.02) return null

  const volume = features.levelSpreadDb < 3.5
    ? "even volume"
    : features.levelSpreadDb < 7
      ? "volume that rises and falls gently"
      : "volume that varies a lot"
  const pauses = features.longestPauseMs >= 3000 || features.pauseRatio >= 0.3
    ? "long pauses"
    : features.pauseRatio >= 0.08
      ? "a few pauses"
      : "almost no pauses"
  const parts = features.quietShare > 0.5 ? [volume, pauses, "mostly quiet"] : [volume, pauses]
  const sentence = parts.join(", ")
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`
}
