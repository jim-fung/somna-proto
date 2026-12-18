import type { Kysely, Selectable } from "kysely"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import { DUE_WINDOW_MS, type ReminderBooking } from "../../../../packages/domain/src/reminders.ts"
import { decryptBooking } from "./bookings.ts"
import type { Delivery, PushTransport } from "./push.ts"

type Db = Kysely<DatabaseSchema>
type Row = Selectable<DatabaseSchema["somna_reminder"]>
type Slot = Pick<Row, "device" | "channel" | "sealed" | "next_at" | "failed" | "retry_at">

const INTERVAL_MS = 5_000
/** A claimed row is left alone by a later run until this has passed, so a restart picks it up again. */
const LEASE_MS = 20_000
const RETRY_MS = 10_000
const CONCURRENCY = 8
const BATCH = 64

/**
 * Sends booked reminder triggers. One process owns it: every run claims rows
 * by a `retry_at` lease, re-reads the row, the installation and its session
 * before each send, and writes results back only while its lease still holds.
 * A provider's acceptance is recorded as 0, not as proof that a device showed
 * anything. Nothing private is logged.
 */
export function startDispatcher(db: Db, key: Uint8Array, transport: PushTransport | null) {
  const inFlight = new Map<AbortController, Slot>()
  let timer: ReturnType<typeof setInterval> | undefined
  let running: Promise<void> | null = null
  let closed = false

  const where = (slot: Pick<Row, "device" | "channel">) =>
    db.updateTable("somna_reminder").where("device", "=", slot.device).where("channel", "=", slot.channel)

  /** The row as it is now, only when its installation is active on the matching session and that session is live. */
  async function current(row: Row, lease: number) {
    const fresh = await db.selectFrom("somna_reminder")
      .innerJoin("somna_installation", "somna_installation.id", "somna_reminder.device")
      .innerJoin("session", "session.id", "somna_reminder.session_id")
      .selectAll("somna_reminder").select("session.expiresAt")
      .where("somna_reminder.device", "=", row.device).where("somna_reminder.channel", "=", row.channel)
      .where("somna_reminder.retry_at", "=", lease).where("somna_reminder.sealed", "=", row.sealed)
      .where("somna_installation.owner", "=", row.owner).where("somna_installation.decision", "=", "active")
      .where("somna_installation.session_id", "=", row.session_id).where("session.userId", "=", row.owner)
      .executeTakeFirst()
    if (fresh === undefined || !(Date.parse(fresh.expiresAt) > Date.now())) return null
    return fresh
  }

  /** The slot after `at` that still lies inside the booking, or null when this was the last. */
  const after = (times: ReadonlyArray<number>, at: number, until: number): number | null => {
    const next = times.find(time => time > Math.max(at, Date.now() - DUE_WINDOW_MS) && time < until)
    return next ?? null
  }

  async function deliver(row: Row) {
    const now = Date.now()
    const lease = now + LEASE_MS
    if (row.next_at === null || row.next_at > now || transport === null) return
    const claimed = await where(row).set({ retry_at: lease }).where("sealed", "=", row.sealed)
      .where("retry_at", "=", row.retry_at).where("next_at", "=", row.next_at).executeTakeFirst()
    if (claimed.numUpdatedRows !== 1n) return
    const settle = (patch: Partial<Slot>) => where(row).set(patch)
      .where("retry_at", "=", lease).where("sealed", "=", row.sealed).execute()
    const drop = async () => {
      await db.deleteFrom("somna_reminder").where("device", "=", row.device).where("channel", "=", row.channel)
        .where("retry_at", "=", lease).where("sealed", "=", row.sealed).execute()
    }

    const at = row.next_at
    const fresh = await current(row, lease)
    // The installation is locked, the session ended, or the booking no longer opens or names another channel.
    if (fresh === null || fresh.until_at <= Date.now()) return void (await drop())
    let booking: ReminderBooking | null = null
    try {
      booking = decryptBooking(key, fresh)
    } catch {
      booking = null
    }
    if (booking === null || booking.channel !== row.channel || !booking.times.includes(at)) return void (await drop())
    if (at + DUE_WINDOW_MS <= now || at > fresh.until_at) return void (await settle({ next_at: after(booking.times, at, fresh.until_at), retry_at: now }))
    if (closed) return

    const controller = new AbortController()
    inFlight.set(controller, { device: row.device, channel: row.channel, sealed: row.sealed, next_at: at, failed: row.failed, retry_at: lease })
    let outcome: Delivery
    try {
      // The transport decides again whether the slot is still inside the window.
      outcome = await transport.send(booking.subscription, row.channel, at, controller.signal)
    } finally {
      inFlight.delete(controller)
    }
    // Interrupted by a revalidation or shutdown: the outcome is unknown, so release the slot untouched.
    if (controller.signal.aborted) return void (await settle({ retry_at: Date.now() }))

    const ended = Date.now()
    switch (outcome) {
      case "accepted":
        await settle({ failed: 0, next_at: after(booking.times, at, fresh.until_at), retry_at: ended })
        break
      case "gone":
        await drop()
        break
      case "failed":
        await settle({ failed: 1, next_at: after(booking.times, at, fresh.until_at), retry_at: ended })
        break
      case "retry":
        // Tried again soon, but a slot that has meanwhile expired is passed over rather than delivered late.
        await settle({ failed: 1, next_at: at + DUE_WINDOW_MS <= ended + RETRY_MS ? after(booking.times, at, fresh.until_at) : at, retry_at: ended + RETRY_MS })
        break
      case "expired":
        await settle({ next_at: after(booking.times, at, fresh.until_at), retry_at: ended })
        break
    }
  }

  async function sweep(now: number) {
    await db.deleteFrom("somna_reminder").where("until_at", "<=", now).execute()
    if (!transport) return
    const due = await db.selectFrom("somna_reminder").selectAll()
      .where("next_at", "<=", now).where("retry_at", "<=", now).where("until_at", ">", now)
      .orderBy("next_at", "asc").limit(BATCH).execute()
    const queue = due
    const work = async () => {
      for (let row = queue.shift(); row !== undefined; row = queue.shift()) {
        if (closed) return
        try {
          await deliver(row)
        } catch {
          // Left for the next run once its lease has passed. Details could name a device, so none are logged.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, work))
  }

  /** One run at a time; later requests share the run in progress. */
  const run = (): Promise<void> => {
    if (running !== null) return running
    running = sweep(Date.now()).catch(() => undefined).finally(() => { running = null })
    return running
  }

  /** A row that disappeared or was replaced while its trigger was being sent is stopped. */
  const revalidate = async (): Promise<void> => {
    for (const [controller, slot] of inFlight) {
      const live = await db.selectFrom("somna_reminder").select("sealed").where("device", "=", slot.device)
        .where("channel", "=", slot.channel).where("retry_at", "=", slot.retry_at)
        .executeTakeFirst().catch(() => undefined)
      if (live === undefined || live.sealed !== slot.sealed) controller.abort()
    }
  }

  const close = async (): Promise<void> => {
    closed = true
    if (timer !== undefined) clearInterval(timer)
    for (const controller of inFlight.keys()) controller.abort()
    await running
  }

  timer = setInterval(() => { void run() }, INTERVAL_MS)
  void run()

  return { close, revalidate }
}
