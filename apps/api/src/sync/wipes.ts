import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import type { CheckWipes, WipeReport } from "../../../../packages/domain/src/wipes.ts"
import type { backups, Audio } from "../recovery/backup.ts"
import type { Journal } from "./journal.ts"

// Only the journal can authorize removal. A status request can retry a
// stranded transfer but cannot wipe a recording, or dispatch a voice job.
export async function checkWipes(db: Kysely<DatabaseSchema>, journal: Journal, audio: () => Promise<Audio>,
  archive: ReturnType<typeof backups>, owner: string, session: string, checks: typeof CheckWipes.Type) {
  const devices = await db.selectFrom("somna_installation").select(["id", "label", "decision", "session_id"])
    .where("owner", "=", owner).execute()
  const current = devices.find(d => d.session_id === session && d.decision === "active")
  const backup = archive.audioInventory(owner)
  const reports: WipeReport[] = []
  for (const { id, local } of checks) {
    const row = await journal.get(owner, id)
    if (!row?.wiped) continue
    let server: WipeReport["server"] = "unknown"
    try {
      const storage = await audio()
      if (await storage.has(owner, id)) {
        server = "failed"
        await storage.drop(owner, id)
        if (!await storage.has(owner, id)) server = "removed"
      } else server = "removed"
    } catch { /* Playback is blocked even if the transfer store is unavailable. */ }
    const checkedAt = Date.now()
    const previous = await db.selectFrom("somna_wipe_ack").select(["device", "confirmed_at"])
      .where("owner", "=", owner).where("recording", "=", id).execute()
    const confirmations = new Map(previous.map(a => [a.device, a.confirmed_at]))
    if (local && current && !confirmations.has(current.id)) {
      await db.insertInto("somna_wipe_ack").values({ owner, recording: id, device: current.id, confirmed_at: checkedAt })
        .onConflict(oc => oc.doNothing()).execute()
      confirmations.set(current.id, checkedAt)
    }
    const jobs = await db.selectFrom("somna_voice_job").select(["purpose", "phase", "recipient", "expires_at", "withdrawn_at"])
      .where("owner", "=", owner).where("recording", "=", id).where("expires_at", ">", checkedAt)
      .distinct().execute()
    // The anti-replay marker outlives processor evidence. Expiry never
    // becomes a claim that the user never requested processing.
    const requested = jobs.length > 0 || !!await db.selectFrom("somna_voice_limit").select("recording")
      .where("owner", "=", owner).where("recording", "=", id).executeTakeFirst()
    reports.push({
      id, checkedAt, server, jobs, requested,
      backup: typeof backup === "string" ? backup : backup.has(id) ? "included" : "excluded",
      devices: devices.map(d => ({
        label: d.label + " · " + new Bun.CryptoHasher("sha256").update(d.id).digest("hex").slice(0, 6), current: d.id === current?.id, active: d.decision === "active",
        confirmedAt: confirmations.get(d.id) ?? null
      }))
    })
  }
  return reports
}
