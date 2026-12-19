import type { Executor } from "./store.ts"

// One clock per database worker. A sync response can repair a changed phone
// clock. Offline, the persisted sample and monotonic elapsed time form a floor.
type Sample = { wall: number; now: number; uncertain: boolean }
let sample: Sample | undefined
let tick = performance.now()
let refresh = false

export function retentionNow() {
  const wall = Date.now()
  const elapsed = Math.floor(performance.now() - tick)
  if (!sample) return wall
  const delta = wall - sample.wall
  // Small wall corrections are ordinary. Across a restart we can still
  // detect a reversal from the last persisted wall sample.
  if (delta + 2_000 < elapsed) sample.uncertain = true
  return sample.now + Math.max(delta, elapsed, 0)
}

export function clockUncertain() {
  retentionNow()
  return sample?.uncertain === true
}

export async function checkpoint(db: Executor, serverNow?: number) {
  if (!sample) {
    const row = await db.get("SELECT value FROM meta WHERE key = 'retention_clock'")
    if (row) sample = JSON.parse(row.value)
    tick = performance.now()
  }
  const estimate = retentionNow()
  if (serverNow !== undefined && sample?.uncertain) refresh = true
  sample = { wall: Date.now(), now: serverNow ?? estimate, uncertain: serverNow === undefined && !!sample?.uncertain }
  tick = performance.now()
  await db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('retention_clock', ?)", JSON.stringify(sample))
  return sample.now
}

export function refreshAfterClockRepair() {
  const required = refresh
  refresh = false
  return required
}
