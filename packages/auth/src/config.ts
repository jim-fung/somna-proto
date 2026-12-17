import type { BetterAuthOptions } from "better-auth"
import type { Kysely } from "kysely"
import { Redacted } from "effect"

export const AUTH_BASE_PATH = "/api/auth"

export interface AuthSettings {
  /** Origin the browser loads the app from, for example http://localhost:4173. */
  readonly baseURL: string
  readonly secret: Redacted.Redacted<string>
}

/**
 * Better Auth options for email and password accounts on SQLite.
 *
 * No mail is sent from this configuration: sign-up signs the person in without
 * email verification and no reset or verification sender is configured.
 */
export const authOptions = (settings: AuthSettings, kysely: Kysely<any>): BetterAuthOptions => ({
  baseURL: settings.baseURL,
  basePath: AUTH_BASE_PATH,
  secret: Redacted.value(settings.secret),
  // SQLite over Kysely: Better Auth stores dates as text and booleans as 0/1
  // and runs each account change inside one transaction.
  database: { db: kysely, type: "sqlite", transaction: true },
  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    requireEmailVerification: false
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24
  },
  rateLimit: {
    enabled: true,
    storage: "memory",
    window: 10,
    max: 50,
    customRules: {
      "/sign-up/email": { window: 10, max: 10 },
      "/sign-in/email": { window: 10, max: 10 }
    }
  },
  telemetry: { enabled: false }
})
