type Turn = () => Promise<void>
const capacities = { urgent: 16, normal: 64, archive: 4, maintenance: 2 }
export type Priority = keyof typeof capacities

/** One owner of the embedded stores. Reserve capacity for removals even
 * when all ordinary slots are full. Transactions are never preempted. */
export function journalWriter() {
  const lanes: Record<Priority, Turn[]> = { urgent: [], normal: [], archive: [], maintenance: [] }
  let stopped = false
  let active: Promise<void> | undefined

  async function drain() {
    // Serve removals first, but grant every occupied lane a turn under
    // continuous load. The between-part yields still admit urgent work.
    let turns = 0
    try {
      for (;;) {
        turns++
        const reserved = turns % 32 === 0 ? lanes.maintenance.shift()
          : turns % 16 === 0 ? lanes.archive.shift()
          : turns % 8 === 0 ? lanes.normal.shift() : undefined
        const next = reserved ?? lanes.urgent.shift() ?? lanes.normal.shift() ?? lanes.archive.shift() ?? lanes.maintenance.shift()
        if (!next) return
        await next()
      }
    } finally { active = undefined }
  }

  function run<A>(work: () => Promise<A>, priority: Priority = "normal", signal?: AbortSignal): Promise<A> {
    const queue = lanes[priority]
    if (stopped || queue.length >= capacities[priority]) return Promise.reject(new Error("Writer busy"))
    return new Promise((resolve, reject) => {
      queue.push(async () => {
        try {
          signal?.throwIfAborted()
          resolve(await work())
        } catch (error) { reject(error) }
      })
      active ??= Promise.resolve().then(drain)
    })
  }

  /** Only a checkpoint or verification between parts may lend its turn.
   * Neither ordinary requests nor urgent requests can start another archive. */
  async function pause() {
    await new Promise<void>(resolve => setImmediate(resolve))
    if (stopped) throw new Error("Writer closing")
    const urgent = lanes.urgent.length
    for (let i = 0; i < urgent; i++) await lanes.urgent.shift()!()
    await lanes.normal.shift()?.()
  }

  return { run, pause, close() { stopped = true; return active } }
}
