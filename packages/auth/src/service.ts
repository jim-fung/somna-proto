import { betterAuth } from "better-auth"
import { getMigrations } from "better-auth/db/migration"
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { Database } from "../../database/server/index.ts"
import { revokeInstallations } from "./installations.ts"
import { AUTH_BASE_PATH, authOptions, type AuthSettings } from "./config.ts"
import { CODE_TTL_MS, consumeCode, configureCodes, failDelivery, forgetCodes, issueCode, normalizeEmail, type CodePurpose } from "./codes.ts"
import { outbox } from "./outbox.ts"
import { deliveryFor, deliveryMode, type DeliverCode } from "./mail.ts"

/** The live schema does not match what this auth configuration writes to. */
export class AuthSchemaDrift extends Schema.TaggedError<AuthSchemaDrift>()("AuthSchemaDrift", {
  problems: Schema.Array(Schema.String)
}) {}

export class AuthUnavailable extends Schema.TaggedError<AuthUnavailable>()("AuthUnavailable", {
  operation: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

/** The identity of a signed-in account whose address is verified. Never includes tokens or credentials. */
export interface AuthenticatedSession {
  readonly user: {
    readonly id: string
    readonly email: string
    readonly name: string
  }
  readonly sessionId: string
}

export interface AuthService {
  /**
   * Answers a request under `/api/auth`: sign-up, sign-in, sign-out and
   * get-session from Better Auth, and the code endpoints under `/somna/`.
   * Every other Better Auth route is closed here.
   */
  readonly handle: (request: Request) => Effect.Effect<Response, AuthUnavailable>
  /** The verified account signed in on a request, from its cookies only, or null. */
  readonly session: (headers: Headers) => Effect.Effect<AuthenticatedSession | null, AuthUnavailable>
}

type FailureCode =
  | "INVALID_INPUT"
  | "INVALID_CODE"
  | "INVALID_CREDENTIALS"
  | "DELIVERY_FAILED"
  | "RATE_LIMITED"
  | "RESEND_COOLDOWN"
  | "INVALID_ORIGIN"
  | "NOT_SIGNED_IN"
  | "OWNER_MISMATCH"
  | "NOT_FOUND"

/** A refusal with a fixed code; the answer never says more than the code. */
class Refused extends Error {
  constructor(readonly code: FailureCode, readonly status: number) {
    super(code)
  }
}

const refuse = (code: FailureCode, status: number): never => {
  throw new Refused(code, status)
}

const failure = (code: FailureCode, status: number): Response =>
  new Response(JSON.stringify({ code }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  })

/** Requests are small JSON; anything larger is not read. */
const MAX_BODY_BYTES = 16 * 1024
/** Throttling window for codes and guesses. */
const WINDOW_MS = 10 * 60 * 1000
const SENDS_PER_WINDOW = 5
const GUESSES_PER_WINDOW = 10
const PASSWORD_TRIES_PER_WINDOW = 5

const Email = Schema.String.check(Schema.isBetweenLength(3, 254), Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/))
/** New passwords: 12 to 128 characters. Existing ones may still be 8. */
const NewPassword = Schema.String.check(Schema.isBetweenLength(12, 128))
const Code = Schema.String.check(Schema.isPattern(/^\d{6}$/))

const SignUpBody = Schema.Struct({
  name: Schema.String.check(Schema.isBetweenLength(1, 80)),
  email: Email,
  password: NewPassword
})
const SendCodeBody = Schema.Struct({ email: Email, purpose: Schema.Literals(["verify", "reset"]) })
const VerifyBody = Schema.Struct({ email: Email, code: Code })
const ResetBody = Schema.Struct({ email: Email, code: Code, newPassword: NewPassword })
const PasswordBody = Schema.Struct({
  currentPassword: Schema.String.check(Schema.isBetweenLength(1, 128)),
  newPassword: NewPassword
})
const CreatedUser = Schema.Struct({ user: Schema.Struct({ email: Email }) })

/** Better Auth routes this server opens, with the one method each accepts. */
const openRoutes: Readonly<Record<string, "GET" | "POST">> = {
  "/sign-up/email": "POST",
  "/sign-in/email": "POST",
  "/sign-out": "POST",
  "/get-session": "GET"
}

/** Counts recent attempts per key, in memory for this process only. */
class Windows {
  private readonly hits = new Map<string, Array<number>>()

  allow(key: string, now: number, max: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < WINDOW_MS)
    if (recent.length >= max) {
      this.hits.set(key, recent)
      return false
    }
    if (this.hits.size > 5000) this.hits.clear()
    this.hits.set(key, [...recent, now])
    return true
  }
}

type Body = unknown | "unreadable" | "too_large"

const readBody = async (request: Request): Promise<Body> => {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return "too_large"
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) return "too_large"
  try {
    return JSON.parse(text)
  } catch {
    return "unreadable"
  }
}

/** The body as the endpoint's schema reads it, or a refusal that says only that it was wrong. */
const bodyOf = <A>(body: Body, decode: (input: unknown) => Option.Option<A>): A => {
  if (body === "unreadable") return refuse("INVALID_INPUT", 400)
  if (body === "too_large") return refuse("INVALID_INPUT", 413)
  const parsed = decode(body)
  if (Option.isNone(parsed)) return refuse("INVALID_INPUT", 400)
  return parsed.value
}

/**
 * Better Auth on the shared Kysely connection, plus Somna's code endpoints.
 * Building the layer compares the database with the schema this configuration
 * expects and fails with AuthSchemaDrift before any request is served if the
 * two differ.
 */
export class Auth extends Context.Service<Auth, AuthService>()("@somna/auth") {
  static readonly layer = (settings: AuthSettings) =>
    Layer.effect(
      Auth,
      Effect.gen(function* () {
        const { kysely } = yield* Database
        const secret = Redacted.value(settings.secret)
        configureCodes(secret)
        const options = authOptions(settings, kysely)

        const plan = yield* Effect.tryPromise({
          try: () => getMigrations(options, { throwOnUnsafe: false }),
          catch: (cause) => new AuthUnavailable({ operation: "schema-check", cause })
        })
        const problems = [
          ...plan.toBeCreated.map((table) => `table ${table.table} is missing`),
          ...plan.toBeAdded.map((table) => `table ${table.table} is missing columns ${Object.keys(table.fields).join(", ")}`),
          ...plan.toBeAddedIndexes.map((index) => `index ${index.name} on ${index.table} is missing`),
          ...plan.schemaProblems,
          ...plan.unsafeChanges
        ]
        if (problems.length > 0) return yield* new AuthSchemaDrift({ problems })

        const auth = betterAuth(options)
        // The adapter and its schema check initialise asynchronously; wait here
        // so a broken database fails the start instead of the first request.
        const context = yield* Effect.tryPromise({
          try: () => auth.$context,
          catch: (cause) => new AuthUnavailable({ operation: "initialise", cause })
        })
        const deliver: DeliverCode = deliveryFor(settings.dataDirectory)
        const throttle = new Windows()
        const origin = new URL(settings.baseURL).origin

        /** A browser names the origin of every POST; a GET is judged by its fetch-site label too. */
        const sameOrigin = (request: Request, required: boolean): void => {
          const site = request.headers.get("sec-fetch-site")
          const source = request.headers.get("origin")
          if (site !== null && site !== "same-origin" && site !== "none") return refuse("INVALID_ORIGIN", 403)
          if (source === null) return required ? refuse("INVALID_ORIGIN", 403) : undefined
          if (source !== origin) return refuse("INVALID_ORIGIN", 403)
        }

        /** Only a verified account counts as signed in. */
        const signedIn = async (headers: Headers) => {
          const found = await auth.api.getSession({ headers })
          return found === null || !found.user.emailVerified ? null : found
        }

        /**
         * Stores a fresh code and puts it in the mail. Unknown addresses get
         * the same answer without any mail, so nothing reveals who has an account.
         */
        const sendCode = async (email: string, purpose: CodePurpose, now: number): Promise<void> => {
          const address = normalizeEmail(email)
          if (!throttle.allow(`send:${purpose}:${address}`, now, SENDS_PER_WINDOW)) return refuse("RATE_LIMITED", 429)
          const user = await kysely.selectFrom("user").select("emailVerified").where("email", "=", address).executeTakeFirst()
          const issued = await kysely.transaction().execute(tx => issueCode(tx, address, purpose, now))
          if (issued === "cooldown") return refuse("RESEND_COOLDOWN", 429)
          if (user === undefined || (purpose === "verify" && user.emailVerified === 1)) return
          try {
            await deliver({ to: address, purpose, code: issued.code, expiresAt: issued.expiresAt })
          } catch {
            // Leave nothing behind that a retry would have to wait for.
            await failDelivery(kysely, address, purpose, issued.expiresAt)
            refuse("DELIVERY_FAILED", 503)
          }
        }

        /** The code endpoints. Each answers `{ ok: true }` or a failure code. */
        const somna = async (request: Request, route: string): Promise<Response> => {
          sameOrigin(request, true)
          if (request.method !== "POST") refuse("NOT_FOUND", 404)
          const now = Date.now()
          const body = await readBody(request)
          const ok = (): Response => new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
          })

          if (route === "/somna/send-code") {
            if (deliveryMode() === "unavailable") return refuse("DELIVERY_FAILED", 503)
            const { email, purpose } = bodyOf(body, Schema.decodeUnknownOption(SendCodeBody))
            await sendCode(email, purpose, now)
            return ok()
          }

          if (route === "/somna/verify") {
            const { email, code } = bodyOf(body, Schema.decodeUnknownOption(VerifyBody))
            const address = normalizeEmail(email)
            if (!throttle.allow(`guess:verify:${address}`, now, GUESSES_PER_WINDOW)) return refuse("RATE_LIMITED", 429)
            const verified = await kysely.transaction().execute(async tx => {
              // A refusal still commits its failed-attempt count.
              if (!await consumeCode(tx, address, "verify", code, Date.now())) return false
              const user = await tx.selectFrom("user").select(["id", "emailVerified"]).where("email", "=", address).executeTakeFirst()
              if (!user || user.emailVerified) return false
              await tx.updateTable("user").set({ emailVerified: 1 }).where("id", "=", user.id).execute()
              await tx.deleteFrom("session").where("userId", "=", user.id).execute()
              return true
            })
            if (!verified) return refuse("INVALID_CODE", 401)
            await outbox(settings.dataDirectory, address, "verify", now + CODE_TTL_MS).catch(() => undefined)
            return ok()
          }

          if (route === "/somna/reset") {
            const { email, code, newPassword } = bodyOf(body, Schema.decodeUnknownOption(ResetBody))
            const address = normalizeEmail(email)
            if (!throttle.allow(`guess:reset:${address}`, now, GUESSES_PER_WINDOW)) return refuse("RATE_LIMITED", 429)
            const password = await context.password.hash(newPassword)
            const reset = await kysely.transaction().execute(async (tx) => {
              if (!await consumeCode(tx, address, "reset", code, Date.now())) return false
              const user = await tx.selectFrom("user").select("id").where("email", "=", address).executeTakeFirst()
              if (!user) return false
              await tx.updateTable("account").set({ password }).where("userId", "=", user.id).where("providerId", "=", "credential").execute()
              await tx.deleteFrom("session").where("userId", "=", user.id).execute()
              await revokeInstallations(tx, user.id)
              await forgetCodes(tx, address)
              return true
            })
            if (!reset) return refuse("INVALID_CODE", 401)
            await outbox(settings.dataDirectory, address, undefined, now + CODE_TTL_MS).catch(() => undefined)
            return ok()
          }

          if (route === "/somna/password") {
            const current = await signedIn(request.headers)
            if (current === null) return refuse("NOT_SIGNED_IN", 401)
            if (request.headers.get("x-somna-owner") !== current.user.id) return refuse("OWNER_MISMATCH", 403)
            const { currentPassword, newPassword } = bodyOf(body, Schema.decodeUnknownOption(PasswordBody))
            const owner = current.user.id
            if (!throttle.allow(`password:${owner}`, now, PASSWORD_TRIES_PER_WINDOW)) return refuse("RATE_LIMITED", 429)
            const account = await kysely.selectFrom("account").select("password").where("userId", "=", owner).where("providerId", "=", "credential").executeTakeFirst()
            const valid = account?.password ? await context.password.verify({ hash: account.password, password: currentPassword }) : false
            if (!valid) return refuse("INVALID_CREDENTIALS", 401)
            const password = await context.password.hash(newPassword)
            await kysely.transaction().execute(async (tx) => {
              const session = await tx.selectFrom("session").select("expiresAt").where("userId", "=", owner)
                .where("id", "=", current.session.id).executeTakeFirst()
              if (!session || !(Date.parse(session.expiresAt) > Date.now())) return refuse("NOT_SIGNED_IN", 401)
              const updated = await tx.updateTable("account").set({ password }).where("userId", "=", owner)
                .where("password", "=", account!.password!).where("providerId", "=", "credential").executeTakeFirst()
              if (Number(updated.numUpdatedRows) !== 1) return refuse("INVALID_CREDENTIALS", 401)
              await forgetCodes(tx, current.user.email)
              // The session that asked keeps working; every other one ends.
              await tx.deleteFrom("session").where("userId", "=", owner).where("id", "!=", current.session.id).execute()
              await revokeInstallations(tx, owner, current.session.id)
            })
            await outbox(settings.dataDirectory, current.user.email, undefined, now + CODE_TTL_MS).catch(() => undefined)
            return ok()
          }

          return refuse("NOT_FOUND", 404)
        }

        const route = async (request: Request): Promise<Response> => {
          const path = new URL(request.url).pathname
          if (request.method === "POST" && !request.headers.has("content-length")) return refuse("INVALID_INPUT", 411)
          if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return refuse("INVALID_INPUT", 413)
          const open = openRoutes[path.slice(AUTH_BASE_PATH.length)]
          if (open !== undefined) {
            sameOrigin(request, open === "POST")
            if (request.method !== open) return refuse("NOT_FOUND", 404)
            if (path === `${AUTH_BASE_PATH}/sign-up/email`) {
              if (deliveryMode() === "unavailable") return refuse("DELIVERY_FAILED", 503)
              // New accounts: bounds here, hashing and storage in Better Auth.
              const body = await readBody(request)
              bodyOf(body, Schema.decodeUnknownOption(SignUpBody))
              const headers = new Headers(request.headers)
              headers.delete("content-length")
              const forwarded = new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) })
              const response = await auth.handler(forwarded)
              if (response.ok) {
                const created = Schema.decodeUnknownOption(CreatedUser)(await response.clone().json().catch(() => null))
                // The account exists but has no session yet; a code is on its way.
                if (Option.isSome(created)) await sendCode(created.value.user.email, "verify", Date.now())
              }
              return response
            }
            if (path === `${AUTH_BASE_PATH}/sign-out`) {
              const current = await signedIn(request.headers)
              if (current) {
                const { user, session } = current
                const expected = request.headers.get("X-Somna-Session")
                if (expected !== null && expected !== session.id) return refuse("NOT_SIGNED_IN", 409)
                // End only the session being presented. A late sign-out must
                // not lock a device that has already registered a new session.
                await kysely.transaction().execute(async tx => {
                  await tx.deleteFrom("somna_reminder").where("session_id", "=", session.id).execute()
                  await tx.deleteFrom("session").where("userId", "=", user.id).where("id", "=", session.id).execute()
                  await tx.updateTable("somna_installation")
                    .set(eb => ({ revision: eb("revision", "+", 1), decision: "lock" as const, acknowledged: 0 }))
                    .where("owner", "=", user.id).where("session_id", "=", session.id)
                    .where("decision", "=", "active").execute()
                })
              }
              // Better Auth still owns clearing the browser's session cookies.
            }
            return auth.handler(request)
          }
          if (path.startsWith(`${AUTH_BASE_PATH}/somna/`)) return somna(request, path.slice(AUTH_BASE_PATH.length))
          return refuse("NOT_FOUND", 404)
        }

        const session = Effect.fn("Auth.session")(function* (headers: Headers) {
          const found = yield* Effect.tryPromise({
            try: () => signedIn(headers),
            catch: (cause) => new AuthUnavailable({ operation: "session", cause })
          })
          if (found === null) return null
          return { user: { id: found.user.id, email: found.user.email, name: found.user.name }, sessionId: found.session.id }
        })

        const handle = (request: Request): Effect.Effect<Response, AuthUnavailable> =>
          Effect.tryPromise({
            try: () =>
              route(request).catch((cause: unknown) => {
                if (cause instanceof Refused) return failure(cause.code, cause.status)
                throw cause
              }),
            // Anything else is a storage or provider failure; its text stays out of every answer and log.
            catch: () => new AuthUnavailable({ operation: "handle" })
          })

        return Auth.of({ handle, session })
      })
    )
}

export { AUTH_BASE_PATH, CODE_TTL_MS }
