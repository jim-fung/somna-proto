import { Context, Effect, Layer, Redacted, Schema } from "effect"

export const AuthReason = Schema.Literals(["credentials", "exists", "invalid", "unknown"])
export type AuthReason = typeof AuthReason.Type

/** The server answered and refused: the reason is safe to show, and names nothing about the account. */
export class AuthRejected extends Schema.TaggedError<AuthRejected>()("somna/auth/Rejected", {
  reason: AuthReason
}) {}

/** The account service couldn't be reached. Nothing is known about the session. */
export class AuthUnreachable extends Schema.TaggedError<AuthUnreachable>()("somna/auth/Unreachable", {}) {}

/** An account as the session check reports it. Only the opaque id is ever bound locally. */
export const Account = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  name: Schema.String
})
export type Account = typeof Account.Type

const Session = Schema.Struct({ user: Account })

export interface Credentials {
  readonly email: string
  readonly password: Redacted.Redacted<string>
}

export interface AuthApi {
  /** The signed-in account, or null when the session has ended. */
  readonly session: Effect.Effect<Account | null, AuthUnreachable>
  readonly signUp: (input: Credentials & { readonly name: string }) => Effect.Effect<Account, AuthRejected | AuthUnreachable>
  readonly signIn: (input: Credentials) => Effect.Effect<Account, AuthRejected | AuthUnreachable>
  /** Asks the server to end the session. A local sign-out proceeds even when this fails. */
  readonly signOut: Effect.Effect<void, AuthUnreachable>
}

const timeout = "8 seconds"

const unreachable = () => new AuthUnreachable()

const post = (path: string, body: unknown) =>
  Effect.tryPromise({
    try: (signal) =>
      fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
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

const reasonOf = (value: unknown, status: number): AuthReason => {
  const code = typeof value === "object" && value !== null && "code" in value && typeof value.code === "string"
    ? value.code
    : ""
  const message = typeof value === "object" && value !== null && "message" in value && typeof value.message === "string"
    ? value.message
    : ""
  if (code === "INVALID_EMAIL_OR_PASSWORD" || /invalid (email|password)/i.test(message)) return "credentials"
  if (code.includes("ALREADY_EXISTS") || /already exists/i.test(message)) return "exists"
  if (status < 500 && (code !== "" || message !== "")) return "invalid"
  return "unknown"
}

const refused = (response: Response): Effect.Effect<never, AuthRejected> =>
  Effect.flatMap(
    bodyJson(response).pipe(Effect.catch(() => Effect.succeed(undefined))),
    (value) => Effect.fail(new AuthRejected({ reason: reasonOf(value, response.status) }))
  )

/**
 * A 2xx body names a signed-in account only when the server also made a
 * session: Better Auth sends `token: null` when sign-up created the account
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

const session = Effect.tryPromise({
  try: (signal) =>
    fetch("/api/auth/get-session", { method: "GET", credentials: "same-origin", signal }),
  catch: unreachable
}).pipe(
  Effect.timeout(timeout),
  Effect.catchTag("TimeoutError", () => Effect.fail(unreachable())),
  Effect.filterOrFail((response) => response.ok, unreachable),
  Effect.flatMap(bodyJson),
  Effect.flatMap((value) => value === null ? Effect.succeed(null) : accountOf(value))
)

/**
 * Better Auth over the same origin, with its session cookie. No token,
 * password or account id is ever put in a URL or in local storage by this
 * service; the password reaches only the request body.
 */
export class Auth extends Context.Service<Auth, AuthApi>()("somna/auth/Auth") {
  static readonly layer = Layer.sync(Auth, () =>
    Auth.of({
      session,
      signUp: ({ name, email, password }) => post("/api/auth/sign-up/email", { name, email, password: Redacted.value(password) }).pipe(Effect.flatMap(signedIn)),
      signIn: ({ email, password }) => post("/api/auth/sign-in/email", { email, password: Redacted.value(password) }).pipe(Effect.flatMap(signedIn)),
      signOut: post("/api/auth/sign-out", {}).pipe(Effect.asVoid)
    })
  )
}
