import { verifyPassword } from "better-auth/crypto"
import { Effect } from "effect"
import type { Kysely } from "kysely"
import type { AuthService } from "../../../packages/auth/src/index.ts"
import { forgetCodes } from "../../../packages/auth/src/codes.ts"
import { outbox } from "../../../packages/auth/src/outbox.ts"
import type { DatabaseSchema } from "../../../packages/database/server/index.ts"
import { assertSession, Denied, installations, type Principal } from "./devices.ts"
import type { syncApi } from "./sync/api.ts"
import type { ApiConfigService } from "./config.ts"
import { jsonResponse } from "./http/headers.ts"
import { manageReminders } from "./reminders/bookings.ts"
import type { PushTransport } from "./reminders/push.ts"

const inputFor = async (request: Request, limit: number): Promise<Record<string, unknown>> => {
  const size = Number(request.headers.get("content-length"))
  if (!size || size > limit || request.headers.get("content-type")?.split(";")[0] !== "application/json") throw new Denied(400)
  const data = await request.json().catch(() => null)
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Denied(400)
  return data as Record<string, unknown>
}

export function accountRoutes(config: ApiConfigService, auth: AuthService, db: Kysely<DatabaseSchema>,
  key: Uint8Array, sync: ReturnType<typeof syncApi>, reminderKey: Uint8Array, push: PushTransport | null) {
  const registry = installations(db, key)
  const attempts = new Map<string, number[]>()
  const cleanMail = () => {
    void outbox(config.dataDirectory).catch(() => undefined)
    void db.deleteFrom("somna_code").where("expires_at", "<=", Date.now()).execute().catch(() => undefined)
  }
  cleanMail()
  const timer = setInterval(cleanMail, 60_000)

  async function close(who: Principal, input: Record<string, unknown>, signal: AbortSignal) {
    if (input.confirm !== true || typeof input.password !== "string" || !input.password || input.password.length > 128) {
      throw new Denied(400)
    }
    const { owner } = who
    const now = Date.now()
    const prior = (attempts.get(owner) ?? []).filter(time => time > now - 600_000)
    if (prior.length >= 5) throw new Denied(429)
    attempts.set(owner, [...prior, now])
    const current = await db.selectFrom("account").select("password").where("userId", "=", owner)
      .where("providerId", "=", "credential").executeTakeFirst()
    const hash = current?.password
    if (!hash || !await verifyPassword({ hash, password: input.password })) throw new Denied(403)
    // Only the server's own authenticated owner can be closed. Recheck both
    // session and password revision *inside* the serialized transaction.
    const complete = await sync.closeAccount(owner, block => db.transaction().execute(async tx => {
      await assertSession(tx, who)
      const row = await tx.selectFrom("account").innerJoin("user", "user.id", "account.userId")
        .select(["user.email", "account.password"]).where("user.id", "=", owner)
        .where("account.providerId", "=", "credential").executeTakeFirst()
      if (!row || row.password !== hash) throw new Denied(403)
      const registered = await tx.selectFrom("somna_installation").select(["id", "revision"])
        .where("owner", "=", owner).where("session_id", "=", who.session).where("decision", "=", "active").executeTakeFirst()
      if (!registered || (input.request !== undefined &&
        (input.deviceId !== registered.id || input.revision !== registered.revision))) throw new Denied(409)
      await registry.close(tx, owner)
      await tx.deleteFrom("somna_voice_limit").where("owner", "=", owner).execute()
      await tx.deleteFrom("somna_wipe_ack").where("owner", "=", owner).execute()
      await tx.deleteFrom("somna_voice_job").where("owner", "=", owner).execute()
      await forgetCodes(tx, row.email)
      await outbox(config.dataDirectory, row.email)
      await tx.deleteFrom("session").where("userId", "=", owner).execute()
      await tx.deleteFrom("account").where("userId", "=", owner).execute()
      await tx.deleteFrom("user").where("id", "=", owner).execute()
      block()
    }), signal)
    attempts.delete(owner)
    const result = jsonResponse({ ok: true, complete }, complete ? 200 : 202)
    const secure = config.origin.startsWith("https:")
    result.headers.append("Set-Cookie", (secure ? "__Secure-" : "") +
      "better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax" + (secure ? "; Secure" : ""))
    return result
  }

  // Account work uses the auth store separately. Leave room for revocation
  // and closure even while ordinary requests are waiting for authentication.
  let running = 0
  async function handle(request: Request, signal = request.signal) {
    const url = new URL(request.url)
    const route = url.pathname.slice("/api/account/".length)
    const limit = route === "close" || route === "revoke" ? 24 : 16
    if (running >= limit) return jsonResponse({ error: "account_unavailable" }, 503)
    running++
    try {
      const read = route === "devices" && request.method === "GET"
      const site = request.headers.get("sec-fetch-site")
      const origin = request.headers.get("origin")
      if ((site && site !== "same-origin" && site !== "none") || ((!read || origin) && origin !== config.origin)) throw new Denied(403)
      if (url.search || !read && request.method !== "POST") throw new Denied(405)
      const input = read ? {} : await inputFor(request, route === "reminders" ? 12_288 : 4096)
      signal.throwIfAborted()
      if (route === "status" || route === "ack") return jsonResponse(await registry.status(input, route === "ack"), 200)
      if (route === "receipt") return jsonResponse(await registry.receipt(input), 200)
      const current = await Effect.runPromise(auth.session(request.headers))
      signal.throwIfAborted()
      if (!current) throw new Denied(401)
      const who = { owner: current.user.id, session: current.sessionId }
      if (request.headers.get("X-Somna-Owner") !== who.owner) throw new Denied(403)
      if (read) return jsonResponse(await registry.list(who), 200)
      if (route === "reminders") return jsonResponse(await manageReminders(db, reminderKey, push, who, input), 200)
      if (route === "register") return jsonResponse(await registry.register(who, input), 200)
      if (route === "rename" || route === "revoke") {
        await registry.change(who, route, input)
        return jsonResponse({ ok: true }, 200)
      }
      if (route === "close") return await close(who, input, signal)
      throw new Denied(404)
    } catch (error) {
      return jsonResponse({ error: "account_unavailable" }, error instanceof Denied ? error.status : 503)
    } finally { running-- }
  }

  return { handle, stop: () => clearInterval(timer) }
}
