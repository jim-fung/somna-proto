import { endianness } from "node:os"

/** Mono 16-bit PCM at the rate both the acoustic features and whisper expect. */
export interface Pcm {
  readonly samples: Int16Array
  readonly sampleRate: number
  readonly durationMs: number
}

export const SAMPLE_RATE = 16_000
const BYTES_PER_SAMPLE = 2

/** Little-endian signed 16-bit bytes as ffmpeg wrote them, whatever this host is. */
export const pcmFromBytes = (bytes: Uint8Array): Pcm => {
  const count = Math.floor(bytes.byteLength / BYTES_PER_SAMPLE)
  const copy = new Uint8Array(count * BYTES_PER_SAMPLE)
  copy.set(bytes.subarray(0, copy.byteLength))
  if (endianness() === "BE") {
    for (let index = 0; index < copy.byteLength; index += 2) {
      const first = copy[index]
      copy[index] = copy[index + 1]
      copy[index + 1] = first
    }
  }
  const samples = new Int16Array(copy.buffer, 0, count)
  return { samples, sampleRate: SAMPLE_RATE, durationMs: (count / SAMPLE_RATE) * 1000 }
}

const writeText = (view: DataView, offset: number, text: string): void => {
  for (let index = 0; index < text.length; index++) view.setUint8(offset + index, text.charCodeAt(index))
}

/** The samples as a 16 kHz mono WAV, the container whisper-cli reads from stdin. */
export const wavBytes = (pcm: Pcm): Uint8Array => {
  const dataBytes = pcm.samples.byteLength
  const wav = new Uint8Array(44 + dataBytes)
  const view = new DataView(wav.buffer)
  writeText(view, 0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeText(view, 8, "WAVE")
  writeText(view, 12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, pcm.sampleRate, true)
  view.setUint32(28, pcm.sampleRate * BYTES_PER_SAMPLE, true)
  view.setUint16(32, BYTES_PER_SAMPLE, true)
  view.setUint16(34, 16, true)
  writeText(view, 36, "data")
  view.setUint32(40, dataBytes, true)
  wav.set(new Uint8Array(pcm.samples.buffer, pcm.samples.byteOffset, dataBytes), 44)
  return wav
}
