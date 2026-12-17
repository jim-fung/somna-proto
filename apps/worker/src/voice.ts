import { Effect, Schema } from "effect"
import { VoiceAnalysis, VoiceMode, demuxerFor } from "../../../packages/ai/src/index.ts"
import { VoiceLanguage } from "../../../packages/domain/src/voice.ts"
import type { VoiceJob, VoiceReply } from "./protocol.ts"

// Each worker accepts one private job. Cancellation interrupts the Effect
// running the decoder or recogniser, which closes its subprocess pipes.
const port = globalThis as unknown as {
  postMessage: (message: VoiceReply) => void
  onmessage: (event: MessageEvent<VoiceJob>) => void
}
const abort = new AbortController()
let active: string | undefined
port.onmessage = ({ data }) => {
  const { id } = data
  if (data.kind === "cancel") {
    if (active === id) abort.abort()
    return
  }
  if (data.kind !== "start" || active !== undefined) return
  active = id
  const { input, tools } = data
  if (!Schema.is(VoiceMode)(input.mode) || !Schema.is(VoiceLanguage)(input.language) ||
      !(input.audio instanceof Uint8Array) || !input.audio.length || !demuxerFor(input.mime)) {
    port.postMessage({ id, kind: "error", reason: "unsupported" })
    return
  }

  const task = Effect.gen(function* () {
    const service = yield* VoiceAnalysis
    return yield* service.analyze(input)
  }).pipe(
    Effect.provide(VoiceAnalysis.layer(tools)),
    Effect.match({
      onSuccess: (result): VoiceReply => ({ id, kind: "ok", value: input.mode === "tone" ? result.tone : result.transcript }),
      onFailure: (failure): VoiceReply => ({
        id, kind: "error", reason: failure._tag === "AudioFailure" ? failure.reason : "unavailable"
      })
    })
  )
  void Effect.runPromise(task, { signal: abort.signal }).then(
    reply => port.postMessage(reply),
    () => port.postMessage(abort.signal.aborted
      ? { id, kind: "cancelled" }
      : { id, kind: "error", reason: "unavailable" })
  )
}
