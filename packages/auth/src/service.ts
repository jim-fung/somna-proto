import { betterAuth } from "better-auth"
import { getMigrations } from "better-auth/db/migration"
import { Context, Effect, Layer, Schema } from "effect"
import { Database } from "../../database/server/index.ts"
import { AUTH_BASE_PATH, authOptions, type AuthSettings } from "./config.ts"

/** The live schema does not match what this auth configuration writes to. */
export class AuthSchemaDrift extends Schema.TaggedError<AuthSchemaDrift>()("AuthSchemaDrift", {
  problems: Schema.Array(Schema.String)
}) {}

export class AuthUnavailable extends Schema.TaggedError<AuthUnavailable>()("AuthUnavailable", {
  operation: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

/** The identity of a signed-in account. Never includes tokens or credentials. */
export interface AuthenticatedSession {
  readonly user: {
    readonly id: string
    readonly email: string
    readonly name: string
  }
}

export interface AuthService {
  /** Answers a request under `/api/auth`: sign-up, sign-in, sign-out, get-session. */
  readonly handle: (request: Request) => Effect.Effect<Response, AuthUnavailable>
  /** The account signed in on a request, from its cookies only, or null. */
  readonly session: (headers: Headers) => Effect.Effect<AuthenticatedSession | null, AuthUnavailable>
}

/**
 * Better Auth on the shared Kysely connection. Building the layer compares the
 * database with the schema this configuration expects and fails with
 * AuthSchemaDrift before any request is served if the two differ.
 */
export class Auth extends Context.Service<Auth, AuthService>()("@somna/auth") {
  static readonly layer = (settings: AuthSettings) =>
    Layer.effect(
      Auth,
      Effect.gen(function* () {
        const { kysely } = yield* Database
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
        yield* Effect.tryPromise({
          try: () => auth.$context,
          catch: (cause) => new AuthUnavailable({ operation: "initialise", cause })
        })

        const session = Effect.fn("Auth.session")(function* (headers: Headers) {
          const found = yield* Effect.tryPromise({
            try: () => auth.api.getSession({ headers }),
            catch: (cause) => new AuthUnavailable({ operation: "session", cause })
          })
          if (found === null) return null
          return { user: { id: found.user.id, email: found.user.email, name: found.user.name } }
        })

        const handle = (request: Request) =>
          Effect.tryPromise({
            try: () => auth.handler(request),
            catch: (cause) => new AuthUnavailable({ operation: "handle", cause })
          })

        return Auth.of({ handle, session })
      })
    )
}

export { AUTH_BASE_PATH }
