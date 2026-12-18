import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import { assertSession, type Principal } from "../devices.ts"

type Db = Kysely<DatabaseSchema>
type Job = DatabaseSchema["somna_voice_job"]
type Claim = Pick<Job, "recording" | "attempt" | "sequence" | "purpose" | "recipient" | "expires_at" | "generation" | "consent">
const MAX_LIFETIME = 30 * 86_400_000

/** A single server owns this embedded store. A new process never inherits
 * permission to dispatch a request held in the old process's memory. */
export function voiceJobs(db: Db) {
  const running = new Map<string, Set<() => void>>()
  const run = crypto.randomUUID()
  const lookup = (owner: string, attempt: string, sequence: number) =>
    db.selectFrom("somna_voice_job").where("owner", "=", owner)
      .where("attempt", "=", attempt).where("sequence", "=", sequence)
  const update = (owner: string, { attempt, sequence }: Claim) =>
    db.updateTable("somna_voice_job").where("owner", "=", owner)
      .where("attempt", "=", attempt).where("sequence", "=", sequence).where("run", "=", run)

  async function cutoff(owner: string, recording: string) {
    const row = await db.selectFrom("somna_voice_limit").where("owner", "=", owner)
      .where("recording", "=", recording).select("expires_at").executeTakeFirst()
    return row?.expires_at ?? Date.now() + MAX_LIFETIME
  }

  async function sweep() {
    const now = Date.now()
    for (const phase of ["reserved", "dispatched"] as const) {
      // The old worker cannot be resumed. Its disappearance doesn't prove
      // that a decoder finished or that any external copies were removed.
      await db.updateTable("somna_voice_job").set({ phase: phase === "reserved" ? "not_sent" : "uncertain" })
        .where("phase", "=", phase)
        .where(eb => eb.or([eb("run", "!=", run), eb("lease_until", "<=", now)])).execute()
    }
    await db.updateTable("somna_voice_limit").set({ expires_at: 0 })
      .where("expires_at", ">", 0).where("expires_at", "<=", now).execute()
    await db.deleteFrom("somna_voice_job").where("expires_at", "<=", now).execute()
  }

  async function reserve(who: Principal, claim: Claim) {
    return db.transaction().execute(async tx => {
      await assertSession(tx, who)
      const now = Date.now()
      const { expires_at } = claim
      if (!Number.isSafeInteger(expires_at) || expires_at <= now || expires_at > now + MAX_LIFETIME) return false
      // The first possible send bounds every later recipient, attempt and
      // purpose, even after a crash or a lost reply. Never issue a result
      // under a later deadline than the client agreed to enforce.
      const key = { owner: who.owner, recording: claim.recording }
      await tx.insertInto("somna_voice_limit").values({ ...key, expires_at })
        .onConflict(oc => oc.doNothing()).execute()
      const limit = await tx.selectFrom("somna_voice_limit").where("owner", "=", key.owner)
        .where("recording", "=", key.recording).select("expires_at").executeTakeFirstOrThrow()
      if (expires_at > limit.expires_at) return false
      const result = await tx.insertInto("somna_voice_job").values({
        ...claim, withdrawn_at: null, owner: who.owner, session_id: who.session, run, expires_at,
        lease_until: Math.min(now + 255_000, expires_at), phase: "reserved",
        received_at: now, dispatched_at: null, released_at: null
      }).onConflict(oc => oc.doNothing()).executeTakeFirst()
      return result.numInsertedOrUpdatedRows === 1n
    })
  }

  async function dispatch(who: Principal, claim: Claim) {
    const now = Date.now()
    const result = await update(who.owner, claim).set({ phase: "dispatched", dispatched_at: now })
      .where("phase", "=", "reserved").where("session_id", "=", who.session)
      .where("withdrawn_at", "is", null).where("lease_until", ">", now).executeTakeFirst()
    return result.numUpdatedRows === 1n
  }

  async function complete(who: Principal, claim: Claim) {
    const now = Date.now()
    const result = await update(who.owner, claim).set({ phase: "completed", released_at: now })
      .where("phase", "=", "dispatched").where("session_id", "=", who.session)
      .where("withdrawn_at", "is", null).where("lease_until", ">", now).executeTakeFirst()
    return result.numUpdatedRows === 1n
  }

  /** Effect finalization runs after the local worker releases its lease.
   * Keep the original outcome if the response was already committed. */
  async function release(who: Principal, claim: Claim) {
    await update(who.owner, claim).set({ phase: "not_sent", released_at: Date.now() })
      .where("phase", "=", "reserved").execute()
    await update(who.owner, claim).set({ phase: "uncertain", released_at: Date.now() })
      .where("phase", "=", "dispatched").execute()
  }

  // Reserve a refusal if a cancellation overtakes the original request.
  async function withdraw(who: Principal, claim: Claim) {
    await reserve(who, claim)
    const result = await update(who.owner, claim).set({ withdrawn_at: Date.now() })
      .where("recording", "=", claim.recording).where("purpose", "=", claim.purpose)
      .where("phase", "in", ["reserved", "dispatched"]).executeTakeFirst()
    if (result.numUpdatedRows === 1n) {
      await update(who.owner, claim).set({ phase: "not_sent", released_at: Date.now() })
        .where("phase", "=", "reserved").execute()
      return true
    }
    return false
  }

  /** Remember how to stop one active worker. */
  const watch = (owner: string, recording: string, stop: () => void) => {
    const key = owner + ":" + recording
    let held = running.get(key)
    if (held === undefined) running.set(key, held = new Set())
    held.add(stop)
  }

  const forget = (owner: string, recording: string, stop: () => void) => {
    const held = running.get(owner + ":" + recording)
    if (held === undefined) return
    held.delete(stop)
    if (held.size === 0) running.delete(owner + ":" + recording)
  }

  /** The wipe turn fences every active job for the recording and stops its
   * workers. Once this commits, no later dispatch for it can cross. */
  async function halt(owner: string, recording: string) {
    try {
      await db.updateTable("somna_voice_job").set({ withdrawn_at: Date.now() })
        .where("owner", "=", owner).where("recording", "=", recording)
        .where("phase", "in", ["reserved", "dispatched"])
        .where("withdrawn_at", "is", null).execute()
    } finally {
      for (const stop of [...(running.get(owner + ":" + recording) ?? [])]) stop()
    }
  }

  async function receipt(owner: string, recording: string, attempt: string, sequence: number) {
    const row = await lookup(owner, attempt, sequence).where("recording", "=", recording)
      .where("expires_at", ">", Date.now())
      .select(["purpose", "phase", "recipient", "received_at", "dispatched_at", "expires_at", "released_at", "withdrawn_at"])
      .executeTakeFirst()
    return row ?? null
  }

  return { cutoff, reserve, dispatch, complete, release, receipt, sweep, withdraw, halt, watch, forget }
}
