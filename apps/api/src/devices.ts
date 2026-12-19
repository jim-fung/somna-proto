import { createHash, createHmac, randomUUID } from "node:crypto"
import type { Insertable, Kysely } from "kysely"
import type { DatabaseSchema } from "../../../packages/database/server/index.ts"
import { revokeInstallations } from "../../../packages/auth/src/installations.ts"

type Db = Kysely<DatabaseSchema>
type Device = Insertable<DatabaseSchema["somna_installation"]>
export type Principal = { owner: string; session: string }

export class Denied extends Error {
  constructor(readonly status: number) { super("Account request refused") }
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex")
const idOf = (value: unknown) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value) ? value : ""
const labelOf = (value: unknown) => {
  if (typeof value !== "string" || !value.trim() || value.length > 48 || /[\p{Cc}\p{Cf}]/u.test(value)) throw new Denied(400)
  return value.trim()
}
const hashOf = (value: unknown) => {
  if (typeof value !== "string" || !/^[\w-]{43}$/.test(value)) throw new Denied(403)
  return digest(value)
}

export async function assertSession(db: Db, { owner, session }: Principal) {
  const active = await db.selectFrom("session").select("expiresAt").where("userId", "=", owner)
    .where("id", "=", session).executeTakeFirst()
  if (!active || !(Date.parse(active.expiresAt) > Date.now())) throw new Denied(401)
}

/** The opaque capability grants only the installation's own decision and
 * acknowledgement. It can never create a session or authorize journal traffic. */
export function installations(db: Db, secret: Uint8Array) {
  const capability = (purpose: "status" | "receipt", id: string) =>
    createHmac("sha256", secret).update("somna/device/" + purpose + "/" + id).digest("base64url")

  async function register(who: Principal, input: Record<string, unknown>) {
    const { owner, session } = who
    const label = labelOf(input.label)
    return db.transaction().execute(async tx => {
      await assertSession(tx, who)
      const current = await tx.selectFrom("somna_installation").selectAll()
        .where("owner", "=", owner).where("session_id", "=", session).executeTakeFirst()
      const previous = !current && input.previous ? await tx.selectFrom("somna_installation").selectAll()
        .where("owner", "=", owner).where("credential", "=", hashOf(input.previous)).executeTakeFirst() : undefined
      const device = current ?? previous
      if (current && current.decision !== "active" || device?.decision === "erase") throw new Denied(403)
      const id = device?.id ?? randomUUID()
      const token = capability("status", id)
      const revision = current?.revision ?? ((previous?.revision ?? 0) + 1)
      if (previous) await tx.deleteFrom("somna_reminder").where("device", "=", id).execute()
      if (previous?.session_id) {
        await tx.deleteFrom("session").where("userId", "=", owner).where("id", "=", previous.session_id).execute()
      }
      const row: Device = {
        id, owner, session_id: session, credential: digest(token), label: device?.label || label,
        seen_at: Date.now(), decision: "active", revision, acknowledged: 0
      }
      if (device) await tx.updateTable("somna_installation").set(row).where("id", "=", id).execute()
      else await tx.insertInto("somna_installation").values(row).execute()
      return { deviceId: id, token, revision }
    })
  }

  async function list({ owner, session }: Principal) {
    const rows = await db.selectFrom("somna_installation").selectAll().where("owner", "=", owner)
      .orderBy("seen_at", "desc").execute()
    return { devices: rows.map(d => ({
      id: d.id, current: d.session_id === session, label: d.label, lastSeen: d.seen_at,
      status: d.decision, acknowledged: d.acknowledged === 1
    })) }
  }

  async function change(who: Principal, route: "rename" | "revoke", input: Record<string, unknown>) {
    const { owner, session } = who
    return db.transaction().execute(async tx => {
      await assertSession(tx, who)
      if (route === "revoke" && input.others === true && !input.id) {
        await revokeInstallations(tx, owner, session)
        await tx.deleteFrom("session").where("userId", "=", owner).where("id", "!=", session).execute()
        return
      }
      const id = idOf(input.id)
      const device = await tx.selectFrom("somna_installation").selectAll().where("owner", "=", owner)
        .where("id", "=", id).executeTakeFirst()
      if (!device) throw new Denied(404)
      if (route === "rename") {
        await tx.updateTable("somna_installation").set({ label: labelOf(input.label) }).where("id", "=", id).execute()
        return
      }
      if (device.session_id === session) throw new Denied(409)
      if (device.decision !== "active") return
      await tx.updateTable("somna_installation").set({ decision: "lock", revision: device.revision + 1, acknowledged: 0 })
        .where("id", "=", id).execute()
      await tx.deleteFrom("somna_reminder").where("device", "=", device.id).execute()
      if (device.session_id) await tx.deleteFrom("session").where("id", "=", device.session_id).where("userId", "=", owner).execute()
    })
  }

  const receiptInfo = async (tx: Db, record: DatabaseSchema["somna_closure"]) => {
    const counts = await tx.selectFrom("somna_installation").select(eb => eb.fn.countAll<number>().as("n"))
      .where("owner", "=", record.owner).where("acknowledged", "=", 0).executeTakeFirstOrThrow()
    return { receipt: record.receipt, complete: record.complete === 1, remaining: Number(counts.n) }
  }
  async function receipt(input: Record<string, unknown>) {
    const row = await db.selectFrom("somna_closure").selectAll()
      .where("receipt_hash", "=", hashOf(input.receiptToken)).executeTakeFirst()
    if (!row) throw new Denied(403)
    return receiptInfo(db, row)
  }
  async function status(input: Record<string, unknown>, ack: boolean) {
    const credential = hashOf(input.token)
    return db.transaction().execute(async tx => {
      const row = await tx.selectFrom("somna_installation").selectAll().where("credential", "=", credential).executeTakeFirst()
      if (!row) throw new Denied(403)
      const { id, revision, decision } = row
      if (ack && (input.revision !== revision || decision === "active")) throw new Denied(409)
      // Settle a lost close response without replaying it. Whichever write
      // commits first wins. A late close cannot use the superseded revision.
      if (!ack && decision === "active" && input.settleClose === revision) {
        await tx.updateTable("somna_installation").set({ revision: revision + 1 })
          .where("id", "=", id).where("revision", "=", revision).execute()
        return { deviceId: id, decision, revision: revision + 1 }
      }
      if (ack && !row.acknowledged) {
        await tx.updateTable("somna_installation").set({ acknowledged: 1 })
          .where("id", "=", id).where("revision", "=", revision).execute()
      } else if (decision === "active" && Date.now() - row.seen_at >= 60_000) {
        await tx.updateTable("somna_installation").set({ seen_at: Date.now() }).where("id", "=", id).execute()
      }
      const result = { deviceId: id, revision, decision }
      if (decision !== "erase") return result
      const closure = await tx.selectFrom("somna_closure").selectAll().where("owner", "=", row.owner).executeTakeFirstOrThrow()
      return { ...result, ...await receiptInfo(tx, closure), ...(ack ? { receiptToken: capability("receipt", closure.receipt) } : {}) }
    })
  }
  async function close(tx: Db, owner: string) {
    const receipt = randomUUID()
    await tx.insertInto("somna_closure").values({
      owner, receipt, receipt_hash: digest(capability("receipt", receipt)), complete: 0
    }).execute()
    await tx.deleteFrom("somna_reminder").where("owner", "=", owner).execute()
    await tx.updateTable("somna_installation").set(eb => ({
      decision: "erase" as const, label: "", seen_at: 0, acknowledged: 0, revision: eb("revision", "+", 1), session_id: null
    })).where("owner", "=", owner).execute()
    return receipt
  }
  return { register, list, status, receipt, change, close }
}
