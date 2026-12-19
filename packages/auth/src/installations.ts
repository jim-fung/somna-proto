import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../database/server/index.ts"

/** Caller also revokes the relevant sessions in the same transaction. An
 * expired session can still have an offline journal that needs to be locked. */
export async function revokeInstallations(db: Kysely<DatabaseSchema>, owner: string, keepSessionId?: string) {
  let query = db.updateTable("somna_installation")
    .set(eb => ({ revision: eb("revision", "+", 1), decision: "lock" as const, acknowledged: 0 }))
    .where("owner", "=", owner).where("decision", "=", "active")
  if (keepSessionId) query = query.where(eb => eb.or([
    eb("session_id", "is", null), eb("session_id", "!=", keepSessionId)
  ]))
  await query.execute()
  let reminders = db.deleteFrom("somna_reminder").where("owner", "=", owner)
  if (keepSessionId) reminders = reminders.where("session_id", "!=", keepSessionId)
  await reminders.execute()
}
