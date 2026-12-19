import { Effect, Layer, Schema } from "effect"
import {
  AnalysisBusy, AudioFailure, VoiceAnalysis, type VoiceInput, type VoiceResult, type VoiceTools
} from "../../../../packages/ai/src/index.ts"
import { MAX_CONCURRENT } from "../../../../packages/ai/src/analysis.ts"
import { VoiceReply, type VoiceJob } from "../../../worker/src/protocol.ts"

const failed = () => new AudioFailure({ reason: "unavailable", tool: "worker" })

/**
 * Lease only while the original request is open. The browser owns deferred
 * jobs. A restart can never redispatch recorded speech using an old grant.
 * A dedicated worker per lease also isolates a stalled decoder from other jobs.
 */
class Dispatcher {
  private closing = false
  private readonly jobs = new Set<() => Promise<void>>()
  constructor(private readonly tools: VoiceTools) {}

  run(input: VoiceInput, signal: AbortSignal): Promise<VoiceResult> {
    if (signal.aborted || this.closing) return Promise.reject(failed())
    if (this.jobs.size >= MAX_CONCURRENT) return Promise.reject(new AnalysisBusy())
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const worker = new Worker(new URL("../../../worker/src/voice.ts", import.meta.url).href, { type: "module" })
      let cancelled = false
      let grace: ReturnType<typeof setTimeout> | undefined
      const stopped = Promise.withResolvers<void>()
      const finish = (result: VoiceResult | AudioFailure) => {
        if (!this.jobs.delete(cancel)) return
        signal.removeEventListener("abort", cancel)
        clearTimeout(deadline)
        clearTimeout(grace)
        worker.terminate()
        stopped.resolve()
        if (cancelled) reject(new AudioFailure({ reason: "timeout" }))
        else if (result instanceof AudioFailure) reject(result)
        else resolve(result)
      }
      const cancel = () => {
        if (!cancelled) {
          cancelled = true
          grace = setTimeout(() => finish(failed()), 1500)
          try { worker.postMessage({ kind: "cancel", id } satisfies VoiceJob) }
          catch { finish(failed()) }
        }
        return stopped.promise
      }
      const deadline = setTimeout(cancel, 245_000)
      this.jobs.add(cancel)
      signal.addEventListener("abort", cancel, { once: true })
      worker.addEventListener("error", event => { event.preventDefault(); finish(failed()) })
      worker.addEventListener("close", () => finish(failed()))
      worker.onmessage = ({ data }) => {
        if (!Schema.is(VoiceReply)(data) || data.id !== id || data.kind === "cancelled") return finish(failed())
        if (data.kind === "error") return finish(new AudioFailure({ reason: data.reason }))
        finish(input.mode === "tone" ? { transcript: null, tone: data.value } : { transcript: data.value, tone: null })
      }
      try { worker.postMessage({ kind: "start", id, tools: this.tools, input } satisfies VoiceJob) }
      catch { finish(failed()) }
    })
  }

  async close() {
    this.closing = true
    await Promise.all([...this.jobs].map(cancel => cancel()))
  }
}

export const workerAnalysis = (tools: VoiceTools) => Layer.effect(VoiceAnalysis, Effect.gen(function* () {
  const local = yield* VoiceAnalysis
  const dispatcher = yield* Effect.acquireRelease(
    Effect.sync(() => new Dispatcher(tools)),
    pool => Effect.promise(() => pool.close())
  )
  return VoiceAnalysis.of({
    available: local.available,
    analyze: input => Effect.callback<VoiceResult, AudioFailure | AnalysisBusy>(resume => {
      const stop = new AbortController()
      const done = dispatcher.run(input, stop.signal).then(
        value => resume(Effect.succeed(value)),
        error => resume(Effect.fail(error instanceof AudioFailure || error instanceof AnalysisBusy ? error : failed()))
      )
      // Do not mark the worker released while a cancelled decoder is still running.
      return Effect.promise(async () => { stop.abort(); await done })
    })
  })
})).pipe(Layer.provide(VoiceAnalysis.layer(tools)))
