import { Effect, Schema } from "effect"
import { access, stat } from "node:fs/promises"
import { constants as fsConstants } from "node:fs"

export const isExecutable = (path: string): Effect.Effect<boolean> =>
  Effect.promise(() => access(path, fsConstants.X_OK).then(() => true, () => false))

export const isReadableFile = (path: string): Effect.Effect<boolean> =>
  Effect.promise(() =>
    access(path, fsConstants.R_OK).then(() => stat(path).then((info) => info.isFile() && info.size > 0, () => false), () => false)
  )

/**
 * Why a local tool could not do its work. The words are fixed and say nothing
 * about the audio.
 */
export const ToolReason = Schema.Literals(["timeout", "overflow", "failed"])
export type ToolReason = typeof ToolReason.Type

export class ToolFailure extends Schema.TaggedError<ToolFailure>()("ToolFailure", {
  reason: ToolReason
}) {}

export interface ToolRun {
  /** argv only: never a shell, so nothing from the request is ever interpolated. */
  readonly command: ReadonlyArray<string>
  readonly input: Uint8Array
  readonly timeoutMs: number
  /** Output past this is dropped and the tool is stopped, so memory stays bounded. */
  readonly maxOutputBytes: number
}

/** Nothing a tool needs beyond the bare system path. */
const childEnvironment = { PATH: "/usr/bin:/bin" } as const

/**
 * Runs one local tool: the input goes in through stdin and its stdout is
 * returned. The tool sees only pipes, is stopped at its time or output bound
 * or when the caller is interrupted, and its stderr is drained and discarded.
 */
export const runTool = (run: ToolRun): Effect.Effect<Uint8Array, ToolFailure> =>
  Effect.callback<Uint8Array, ToolFailure>((resume, signal) => {
    const child = Bun.spawn([...run.command], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnvironment
    })
    let stopped: ToolReason | null = null
    const stop = (reason: ToolReason) => {
      if (stopped === null) stopped = reason
      child.kill()
    }
    const onAbort = () => stop("timeout")
    const timer = setTimeout(onAbort, run.timeoutMs)
    signal.addEventListener("abort", onAbort, { once: true })
    if (signal.aborted) onAbort()

    const settled = (async () => {
      // A tool that gives up on its input closes the pipe; its exit code says so.
      const feed = async () => {
        try {
          await child.stdin.write(run.input)
          await child.stdin.end()
        } catch {
          // Reported through the exit code.
        }
      }
      const collect = async () => {
        const reader = child.stdout.getReader()
        const chunks: Array<Uint8Array> = []
        let total = 0
        while (true) {
          const next = await reader.read()
          if (next.done === true) break
          total += next.value.byteLength
          if (total > run.maxOutputBytes) {
            stop("overflow")
            break
          }
          chunks.push(next.value)
        }
        const output = new Uint8Array(Math.min(total, run.maxOutputBytes))
        let offset = 0
        for (const chunk of chunks) {
          output.set(chunk.length > output.length - offset ? chunk.subarray(0, output.length - offset) : chunk, offset)
          offset += chunk.length
        }
        return output
      }
      const drain = async () => {
        await new Response(child.stderr).arrayBuffer()
      }
      const [, output, , code] = await Promise.all([feed(), collect(), drain(), child.exited])
      return { output, code }
    })()

    const finish = (result: Effect.Effect<Uint8Array, ToolFailure>) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resume(result)
    }
    settled.then(
      ({ output, code }) =>
        finish(
          stopped === "timeout" || stopped === "overflow"
            ? Effect.fail(new ToolFailure({ reason: stopped }))
            : code === 0
              ? Effect.succeed(output)
              : Effect.fail(new ToolFailure({ reason: "failed" }))
        ),
      () => finish(Effect.fail(new ToolFailure({ reason: "failed" })))
    )
  })
