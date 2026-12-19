import { Schema } from "effect"
import { DAY, requireOwner, send } from "../review/Analysis.ts"

export const historyPrefix = "somna.voice.live.v1:"
export const historyEvent = "somna-live-history"
const History = Schema.Struct({
  purpose: Schema.Literal("transcribe"),
  frames: Schema.Array(Schema.Struct({ from: Schema.Int, to: Schema.Int, received: Schema.Boolean })),
  recipient: Schema.String,
  closed: Schema.Boolean,
  // Legacy histories did not have independently queryable receipt ids.
  attempt: Schema.optionalKey(Schema.String),
  start: Schema.optionalKey(Schema.Int),
  duration: Schema.optionalKey(Schema.Int),
  until: Schema.optionalKey(Schema.Int),
  released: Schema.optionalKey(Schema.Boolean)
})
type History = typeof History.Type

// Evidence survives discard. Neither the grant itself nor sound or words are kept.
export function beginHistory(ownerId: string, id: string, start: number, attempt: string, until: number, recipient: string) {
  const key = historyPrefix + ownerId + ":" + Date.now() + ":" + attempt + ":" + id
  const frames: Array<{ from: number; to: number; received: boolean }> = []
  function save(closed = false) {
    // A delayed reply must never recreate history after account erasure.
    const stored = localStorage.getItem(key)
    if ((frames.length || closed) && !stored) throw new Error("Live history was cleared")
    const prior = stored ? Schema.decodeUnknownSync(History)(JSON.parse(stored)) : undefined
    localStorage.setItem(key, JSON.stringify({ ...prior, purpose: "transcribe", recipient, frames, closed, attempt, start, until }))
    window.dispatchEvent(new Event(historyEvent))
  }
  save()
  return { frames, save }
}

function histories(owner: string, recording?: string) {
  const scope = historyPrefix + owner + ":"
  const rows: Array<{ key: string; id: string; started: number; value: History }> = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(scope)) continue
    const id = key.slice(key.lastIndexOf(":") + 1)
    if (recording && id !== recording) continue
    try {
      const started = Number(key.slice(scope.length).split(":")[0])
      const value = Schema.decodeUnknownSync(History)(JSON.parse(localStorage.getItem(key) ?? "null"))
      if ((value.until ?? started + 30 * DAY) <= Date.now()) localStorage.removeItem(key)
      else rows.push({ key, id, started, value })
    } catch { /* One unreadable receipt must not hide another interval. */ }
  }
  return rows.sort((a, b) => a.started - b.started)
}

const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1) + "s"
const stamp = (time: number) => new Date(time).toLocaleString()
export const Activity = Schema.Struct({
  key: Schema.String, id: Schema.String, title: Schema.String, recipient: Schema.String, timing: Schema.String,
  ranges: Schema.String, status: Schema.String, check: Schema.Boolean
})

/** Coverage is approximate. Never turn a lost acknowledgement into proof of non-delivery. */
export function liveActivity(owner: string): Array<typeof Activity.Type> {
  try {
    const ends = new Map<string, number>()
    return histories(owner).map(({ key, id, started, value: v }) => {
      const start = v.start ?? started
      const first = v.frames[0]
      let cursor = ends.get(id) ?? start
      const ranges: string[] = []
      for (const frame of v.frames) {
        if (frame.from - cursor > 100) ranges.push("Gap " + seconds(cursor - start) + "–" + seconds(frame.from - start))
        ranges.push((frame.received ? "Acknowledged " : "Uncertain ") +
          seconds(frame.from - start) + "–" + seconds(frame.to - start))
        cursor = Math.max(cursor, frame.to)
      }
      if (v.duration !== undefined && start + v.duration - cursor > 100) {
        ranges.push("Gap " + seconds(cursor - start) + "–" + seconds(v.duration))
      }
      ends.set(id, cursor)
      const released = v.released || v.frames.every(f => f.received)
      const timing = first ? "First possible send " + stamp(first.to) : "No clips sent"
      return {
        key, id, title: "Live transcription · " + stamp(started), recipient: v.recipient,
        timing: timing + (v.until ? ". Original cutoff " + stamp(v.until) + "." : ". Earlier cutoff unavailable."),
        ranges: ranges.join(" · "),
        status: (v.closed ? "Access closed." : "Closure unconfirmed. Access times out after 25 seconds of inactivity.") +
          (first ? released ? " Worker released." : " Worker cleanup unconfirmed." : ""),
        check: !!v.attempt && !released
      }
    }).reverse()
  } catch { return [] }
}

// A frame must finish before the next may leave. Only the final frame can
// lack a reply. Query its receipt without transmitting another audio byte.
export async function checkCleanup(owner: string, key: string) {
  try {
    requireOwner(owner)
    const row = histories(owner).find(r => r.key === key)
    if (!row?.value.attempt || !row.value.frames.length) return
    const result = await send("/api/voice/attempt", AbortSignal.timeout(5_000), { method: "POST",
      headers: { "X-Somna-Owner": owner, "X-Somna-Recording": row.id, "X-Somna-Attempt": row.value.attempt,
        "X-Somna-Sequence": String(row.value.frames.length - 1) } })
    if (!Schema.is(Schema.Struct({ outcome: Schema.Struct({ released_at: Schema.Int }) }))(result)) return
    requireOwner(owner)
    const latest = histories(owner).find(r => r.key === key)
    if (latest && latest.value.frames.length === row.value.frames.length) {
      localStorage.setItem(key, JSON.stringify({ ...latest.value, released: true }))
      window.dispatchEvent(new Event(historyEvent))
    }
  } catch { /* No reply means cleanup remains unconfirmed. */ }
}

export function liveSummary(ownerId: string, id: string, durationMs: number): string {
  try {
    const rows = histories(ownerId, id)
    if (!rows.length) return ""
    const last = rows.at(-1)
    // The local take can continue long after live transcription ended.
    // Review knows its full duration, even for an interrupted draft.
    if (last?.value.start && durationMs > 0 && last.value.duration !== Math.round(durationMs)) {
      localStorage.setItem(last.key, JSON.stringify({ ...last.value, duration: Math.round(durationMs) }))
      window.dispatchEvent(new Event(historyEvent))
    }
    const frames = rows.flatMap(row => row.value.frames)
    if (!frames.length) return "Live text was enabled. No complete clips were sent."
    const covered = frames.reduce((ms, frame) => ms + (frame.received ? Math.max(0, frame.to - frame.from) : 0), 0)
    return "Live text covered about " + seconds(Math.min(covered, durationMs)) + " of " + seconds(durationMs) +
      ". Check gaps and uncertain clips in live activity."
  } catch { return "" }
}
