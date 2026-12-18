import { createHmac } from "node:crypto"
import { Schema } from "effect"
import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import { ReminderBooking, SCHEDULE_HORIZON_MS, type ReminderReply } from "../../../../packages/domain/src/reminders.ts"
import { Denied, type Principal } from "../devices.ts"
import { open, seal } from "../sync/keys.ts"
import type { PushTransport } from "./push.ts"

type Row = DatabaseSchema["somna_reminder"]
const context = (row: Pick<Row, "device" | "session_id" | "channel">) =>
  JSON.stringify([row.device, row.session_id, row.channel])

export function decryptBooking(key: Uint8Array, row: Row): ReminderBooking {
  const bytes = open(key, context(row), Buffer.from(row.sealed, "base64"))
  return Schema.decodeUnknownSync(ReminderBooking)(JSON.parse(bytes.toString()))
}

function parseBooking(input: unknown, transport: PushTransport, now: number): ReminderBooking {
  const parsed = Schema.decodeUnknownOption(ReminderBooking)(input)
  if (parsed._tag === "None") throw new Denied(400)
  const { subscription, times } = parsed.value
  if (!transport.allowed(subscription)) throw new Denied(422)
  if (times.some((at, i) => at > now + SCHEDULE_HORIZON_MS + 60_000 || at < now - 60_000 ||
    (i > 0 && at <= times[i - 1]))) throw new Denied(400)
  return parsed.value
}

/** The authenticated session selects the installation. The page never supplies
 * a device or another account's identifier. Changes use a revision even when
 * the booking no longer exists, so replay after cancellation fails closed. */
export function manageReminders(db: Kysely<DatabaseSchema>, key: Uint8Array, transport: PushTransport | null,
  { owner, session }: Principal, input: Record<string, unknown>): Promise<ReminderReply> {
  return db.transaction().execute(async tx => {
    const device = await tx.selectFrom("somna_installation as i").innerJoin("session as s", "s.id", "i.session_id")
      .select(["i.id", "i.reminder_rev", "s.expiresAt"]).where("i.owner", "=", owner)
      .where("s.userId", "=", owner).where("s.id", "=", session).where("i.decision", "=", "active").executeTakeFirst()
    const now = Date.now()
    if (!device || !(Date.parse(device.expiresAt) > now)) throw new Denied(401)
    const previous = await tx.selectFrom("somna_reminder").select(["channel", "until_at", "failed", "session_id"])
      .where("device", "=", device.id).executeTakeFirst()
    const current = previous && previous.session_id === session && previous.until_at > now ? previous : null
    const reply: ReminderReply = {
      publicKey: transport?.publicKey ?? null, revision: device.reminder_rev, channel: current?.channel ?? null,
      until: current?.until_at ?? null, failed: current?.failed === 1
    }
    if (input.action === "status") return reply
    if (input.action !== "replace" && input.action !== "disable") throw new Denied(400)
    if (input.revision !== device.reminder_rev) throw new Denied(409)
    const revision = device.reminder_rev + 1
    await tx.updateTable("somna_installation").set({ reminder_rev: revision }).where("id", "=", device.id).execute()
    await tx.deleteFrom("somna_reminder").where("device", "=", device.id).execute()
    if (input.action === "disable") return { ...reply, revision, channel: null, until: null, failed: false }

    if (!transport) throw new Denied(503)
    const booking = parseBooking(input.booking, transport, now)
    if (booking.channel === previous?.channel) throw new Denied(409)
    const until = Math.min(now + SCHEDULE_HORIZON_MS, Date.parse(device.expiresAt))
    const times = booking.times.filter(at => at > now && at < until)
    const hash = createHmac("sha256", key).update(booking.subscription.endpoint).digest("base64url")
    const prior = await tx.selectFrom("somna_reminder").select("device").where("endpoint_hash", "=", hash).executeTakeFirst()
    if (prior) throw new Denied(409)
    const binding = { device: device.id, session_id: session, channel: booking.channel }
    await tx.insertInto("somna_reminder").values({
      ...binding, owner, endpoint_hash: hash, until_at: until, next_at: times[0] ?? null, retry_at: 0, failed: 0,
      sealed: seal(key, context(binding), Buffer.from(JSON.stringify({ ...booking, times }))).toString("base64")
    }).execute()
    return { ...reply, revision, channel: booking.channel, until, failed: false }
  })
}
