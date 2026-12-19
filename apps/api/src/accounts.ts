import { Context, Effect, Layer, Schema } from "effect"
import { sql } from "kysely"
import { Auth, AuthUnavailable } from "../../../packages/auth/src/index.ts"
import { deliveryMode } from "../../../packages/auth/src/mail.ts"
import { Database } from "../../../packages/database/server/index.ts"

export class StatusReport extends Schema.Class<StatusReport>("somna.api.Status")({
  status: Schema.Literal("ok"),
  database: Schema.Literal("up"),
  accounts: Schema.Literal("ready"),
  mail: Schema.Literals(["local", "email", "unavailable"])
}) {}

export class AccountView extends Schema.Class<AccountView>("somna.api.Account")({
  user: Schema.Struct({
    id: Schema.String,
    email: Schema.String,
    name: Schema.String
  })
}) {}

export class ServiceUnavailable extends Schema.TaggedError<ServiceUnavailable>()("ServiceUnavailable", {
  service: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

export class NotSignedIn extends Schema.TaggedError<NotSignedIn>()("NotSignedIn", {}) {}

export interface AccountsService {
  /** Non-sensitive readiness of the database and the account store. */
  readonly status: Effect.Effect<StatusReport, ServiceUnavailable>
  /** The account signed in on a request. */
  readonly current: (headers: Headers) => Effect.Effect<AccountView, ServiceUnavailable | NotSignedIn>
}

/**
 * The non-sensitive status read and the signed-in account read. Both go through
 * the Auth service, so every identity question has one implementation.
 */
export class Accounts extends Context.Service<Accounts, AccountsService>()("@somna/api/Accounts") {
  static readonly layer = Layer.effect(
    Accounts,
    Effect.gen(function* () {
      const { kysely } = yield* Database
      const auth = yield* Auth

      const status = Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => sql`select 1`.execute(kysely),
          catch: (cause) => new ServiceUnavailable({ service: "database", cause })
        })
        return new StatusReport({ status: "ok", database: "up", accounts: "ready", mail: deliveryMode() })
      })

      const current = Effect.fn("Accounts.current")(function* (headers: Headers) {
        const found = yield* auth.session(headers).pipe(
          Effect.mapError((cause) => new ServiceUnavailable({ service: "accounts", cause }))
        )
        if (found === null) return yield* new NotSignedIn()
        return new AccountView({ user: found.user })
      })

      return Accounts.of({ status, current })
    })
  )
}

export const AccountsLayer = Accounts.layer
