import { Context, Effect, Layer, Redacted, Schema } from "effect"

/**
 * Why the account service refused. Each is safe to show and says nothing
 * about whether an address belongs to an account.
 */
export const AuthReason = Schema.Literals([
  "credentials",
  "exists",
  "unverified",
  "code",
  "rateLimited",
  "cooldown",
  "delivery",
  "invalid",
  "unknown"
])
export type AuthReason = typeof AuthReason.Type

/** The server answered and refused. */
export class AuthRejected extends Schema.TaggedError<AuthRejected>()("somna/auth/Rejected", {
  reason: AuthReason
}) {}

/** The account service couldn't be reached, or said it is too busy right now. Nothing is known. */
export class AuthUnreachable extends Schema.TaggedError<AuthUnreachable>()("somna/auth/Unreachable", {}) {}

/** An account as the session reports it. Only the opaque id is ever bound locally. */
export const Account = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  name: Schema.String
})
export type Account = typeof Account.Type

const Session = Schema.Struct({ user: Account })

/** The session as the server reports it: the account, and when the session ends if the server says. */
export const SessionInfo = Schema.Struct({ account: Account, sessionId: Schema.String, expiresAt: Schema.NullOr(Schema.Number) })
export type SessionInfo = typeof SessionInfo.Type

export interface Credentials {
  readonly email: string
  readonly password: Redacted.Redacted<string>
}

export type CodePurpose = "verify" | "reset"

/** An existing password may be short; a new one is a passphrase. */
export const PASSWORD_MIN = 8
export const NEW_PASSWORD_MIN = 12
export const PASSWORD_MAX = 128

export interface AuthApi {
  /** The signed-in account, or null when the session has ended. */
  readonly session: Effect.Effect<Account | null, AuthUnreachable>
  /** The account the session belongs to, as the account service reports it. Null without a session. */
  readonly account: Effect.Effect<Account | null, AuthUnreachable>
  /** The signed-in account and when its session ends, or null when the session has ended. */
  readonly inspection: Effect.Effect<SessionInfo | null, AuthUnreachable>
  /**
   * Creates the account and sends a verification code. No session follows:
   * the journal opens only after the code is verified and the person signs in.
   */
  readonly signUp: (input: Credentials & { readonly name: string }) => Effect.Effect<void, AuthRejected | AuthUnreachable>
  readonly signIn: (input: Credentials) => Effect.Effect<Account, AuthRejected | AuthUnreachable>
  /** Sends a six-digit code. The answer is the same whether or not the address has an account. */
  readonly sendCode: (input: { readonly email: string; readonly purpose: CodePurpose }) => Effect.Effect<void, AuthRejected | AuthUnreachable>
  readonly verify: (input: { readonly email: string; readonly code: Redacted.Redacted<string> }) => Effect.Effect<void, AuthRejected | AuthUnreachable>
  /** Sets a new password with a reset code. A fresh sign-in follows; no session is made here. */
  readonly reset: (input: {
    readonly email: string
    readonly code: Redacted.Redacted<string>
    readonly newPassword: Redacted.Redacted<string>
  }) => Effect.Effect<void, AuthRejected | AuthUnreachable>
  /** Changes the password of the signed-in account. The current session is kept. */
  readonly changePassword: (input: {
    readonly ownerId: string
    readonly currentPassword: Redacted.Redacted<string>
    readonly newPassword: Redacted.Redacted<string>
  }) => Effect.Effect<void, AuthRejected | AuthUnreachable>
  /**
   * Asks the server to end the session. Fails when the server could not be
   * reached or did not confirm, so the caller knows the request is still
   * outstanding. A local sign-out proceeds either way.
   */
  readonly endSession: (id: string) => Effect.Effect<void, AuthUnreachable>
  readonly signOut: Effect.Effect<void, AuthUnreachable>
}

const timeout = "8 seconds"

const unreachable = () => new AuthUnreachable()

interface Request {
  readonly path: string
  readonly body?: unknown
  readonly ownerId?: string
  readonly sessionId?: string
}

const send = (request: Request) =>
  Effect.tryPromise({
    try: (signal) =>
      fetch(request.path, {
        method: request.body === undefined ? "GET" : "POST",
        headers: {
          ...(request.body === undefined ? {} : { "content-type": "application/json" }),
          ...(request.sessionId ? { "X-Somna-Session": request.sessionId } : {}),
          ...(request.ownerId === undefined ? {} : { "X-Somna-Owner": request.ownerId })
        },
        credentials: "same-origin",
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal
      }),
    catch: unreachable
  }).pipe(
    Effect.timeout(timeout),
    Effect.catchTag("TimeoutError", () => Effect.fail(unreachable()))
  )

const bodyJson = (response: Response): Effect.Effect<unknown, AuthUnreachable> =>
  Effect.tryPromise({
    try: () => response.json(),
    catch: unreachable
  })

const accountOf = (value: unknown): Effect.Effect<Account, AuthUnreachable> =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(Session)(value).user,
    catch: unreachable
  })

const text = (value: unknown, key: string): string => {
  if (typeof value !== "object" || value === null) return ""
  const field = (value as Record<string, unknown>)[key]
  return typeof field === "string" ? field : ""
}

const reasonOf = (value: unknown, status: number): AuthReason => {
  const code = text(value, "code")
  const message = text(value, "message")
  if (code === "EMAIL_NOT_VERIFIED") return "unverified"
  if (code === "INVALID_CODE") return "code"
  if (code === "RESEND_COOLDOWN") return "cooldown"
  if (code === "RATE_LIMITED" || status === 429) return "rateLimited"
  if (code === "DELIVERY_FAILED") return "delivery"
  if (code === "INVALID_INPUT") return "invalid"
  if (code === "INVALID_CREDENTIALS" || code === "INVALID_EMAIL_OR_PASSWORD" || /invalid (email|password)/i.test(message)) {
    return "credentials"
  }
  if (code.includes("ALREADY_EXISTS") || /already exists/i.test(message)) return "exists"
  if (status < 500 && (code !== "" || message !== "")) return "invalid"
  return "unknown"
}

const refused = (response: Response): Effect.Effect<never, AuthRejected | AuthUnreachable> =>
  Effect.flatMap(bodyJson(response).pipe(Effect.catch(() => Effect.succeed(undefined))), value => {
    const reason = reasonOf(value, response.status)
    return Effect.fail(response.status === 503 && reason !== "delivery" ? unreachable() : new AuthRejected({ reason }))
  })

/** Any 2xx is a yes. Every other answer names a reason or means the service is away. */
const accepted = (response: Response): Effect.Effect<void, AuthRejected | AuthUnreachable> =>
  response.ok ? Effect.void : refused(response)

/**
 * A 2xx body names a signed-in account only when the server also made a
 * session: Better Auth sends `token: null` when sign-up created an account
 * without signing it in. The token itself is used for nothing and kept nowhere.
 */
const established = (value: unknown): boolean =>
  typeof value === "object" && value !== null && "token" in value && typeof value.token === "string" && value.token !== ""

/** The signed-in account from a response, or the refusal a failed one names. */
const signedIn = (response: Response): Effect.Effect<Account, AuthRejected | AuthUnreachable> =>
  response.ok
    ? bodyJson(response).pipe(
        Effect.flatMap((value) =>
          established(value)
            ? accountOf(value).pipe(Effect.mapError(() => new AuthRejected({ reason: "unknown" })))
            : Effect.fail(new AuthRejected({ reason: reasonOf(value, response.status) }))
        )
      )
    : refused(response)

const session = Effect.flatMap(send({ path: "/api/auth/get-session" }), (response) =>
  response.ok
    ? Effect.flatMap(bodyJson(response), (value) => (value === null ? Effect.succeed(null) : accountOf(value)))
    : Effect.fail(unreachable()))

/** When the server says the session ends, as epoch milliseconds; null when it does not say. */
const expiresAtOf = (value: unknown): number | null => {
  if (typeof value !== "object" || value === null) return null
  const session = (value as Record<string, unknown>).session
  if (typeof session !== "object" || session === null) return null
  const raw = (session as Record<string, unknown>).expiresAt
  if (typeof raw !== "string") return null
  const at = Date.parse(raw)
  return Number.isFinite(at) ? at : null
}

const inspection = Effect.flatMap(send({ path: "/api/auth/get-session" }), (response) =>
  response.ok
    ? Effect.flatMap(bodyJson(response), (value) =>
      value === null
        ? Effect.succeed(null)
        : Effect.map(accountOf(value), (account) => ({ account, sessionId: text((value as { session?: unknown }).session, "id"), expiresAt: expiresAtOf(value) })))
    : Effect.fail(unreachable()))

/** 401 is simply "no session"; any other failure means the service could not answer. */
const account = Effect.flatMap(send({ path: "/api/account" }), (response) =>
  response.status === 401
    ? Effect.succeed(null)
    : response.ok
    ? Effect.flatMap(bodyJson(response), (value) => accountOf(value).pipe(Effect.mapError(() => unreachable())))
    : Effect.fail(unreachable()))

/**
 * Better Auth over the same origin, with its session cookie, plus Somna's
 * own code and password routes beside it. No token, code or password is
 * ever put in a URL or in local storage by this service: secrets reach only
 * a request body.
 */
export class Auth extends Context.Service<Auth, AuthApi>()("somna/auth/Auth") {
  static readonly layer = Layer.sync(Auth, () =>
    Auth.of({
      session,
      account,
      inspection,
      signUp: ({ name, email, password }) =>
        send({ path: "/api/auth/sign-up/email", body: { name, email, password: Redacted.value(password) } }).pipe(
          Effect.flatMap(accepted)
        ),
      signIn: ({ email, password }) =>
        send({ path: "/api/auth/sign-in/email", body: { email, password: Redacted.value(password) } }).pipe(
          Effect.flatMap(signedIn)
        ),
      sendCode: ({ email, purpose }) =>
        send({ path: "/api/auth/somna/send-code", body: { email, purpose } }).pipe(Effect.flatMap(accepted)),
      verify: ({ email, code }) =>
        send({ path: "/api/auth/somna/verify", body: { email, code: Redacted.value(code) } }).pipe(Effect.flatMap(accepted)),
      reset: ({ email, code, newPassword }) =>
        send({
          path: "/api/auth/somna/reset",
          body: { email, code: Redacted.value(code), newPassword: Redacted.value(newPassword) }
        }).pipe(Effect.flatMap(accepted)),
      changePassword: ({ ownerId, currentPassword, newPassword }) =>
        send({
          path: "/api/auth/somna/password",
          ownerId,
          body: { currentPassword: Redacted.value(currentPassword), newPassword: Redacted.value(newPassword) }
        }).pipe(Effect.flatMap(accepted)),
      endSession: (sessionId) => send({ path: "/api/auth/sign-out", body: {}, sessionId }).pipe(
        Effect.flatMap((response) => response.ok ? Effect.void : Effect.fail(unreachable()))
      ),
      signOut: send({ path: "/api/auth/sign-out", body: {} }).pipe(
        Effect.flatMap((response) => (response.ok ? Effect.void : Effect.fail(unreachable())))
      )
    })
  )
}
