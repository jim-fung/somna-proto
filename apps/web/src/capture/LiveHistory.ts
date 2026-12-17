import { Schema } from "effect"
import { DAY } from "../review/Analysis.ts"

const prefix = "somna.voice.live.v1:"

// Carry evidence across discard without retaining audio, words or the server grant.
export function beginHistory(ownerId: string, id: string) {
  const started = Date.now()
  const scope = prefix + ownerId + ":"
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(scope) && Number(key.slice(scope.length).split(":")[0]) <= started - 30 * DAY) {
      localStorage.removeItem(key)
    }
  }
  const key = scope + started + ":" + id
  const frames: Array<{ from: number; to: number; received: boolean }> = []
  const save = (closed = false) => localStorage.setItem(key, JSON.stringify({
    purpose: "transcribe", recipient: location.origin, frames, closed
  }))
  save()
  return { frames, save }
}

const History = Schema.Struct({
  frames: Schema.Array(Schema.Struct({ from: Schema.Int, to: Schema.Int, received: Schema.Boolean })),
  closed: Schema.Boolean
})

export function liveSummary(ownerId: string, id: string, durationMs: number): string {
  try {
    const key = Object.keys(localStorage).find((key) => key.startsWith(prefix + ownerId + ":") && key.endsWith(":" + id))
    if (!key) return ""
    const history = Schema.decodeUnknownSync(History)(JSON.parse(localStorage.getItem(key) ?? "null"))
    const covered = history.frames.reduce((ms, frame) => ms + (frame.received ? Math.max(0, frame.to - frame.from) : 0), 0)
    if (!history.frames.length) return "Live text was enabled. No complete clips were sent."
    const total = Math.floor(durationMs / 1000)
    const seconds = Math.min(total, Math.round(covered / 1000))
    return [
      "Live text covered about " + seconds + " of " + total + " seconds. Check for missing words.",
      history.frames.some((f) => !f.received) ? "A clip may have reached the server without a reply." : "",
      history.closed ? "" : "The server hasn't confirmed the end of the session. Live access expires after 25 seconds of inactivity."
    ].filter(Boolean).join(" ")
  } catch { return "" }
}
