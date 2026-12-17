import type { BetterAuthOptions } from "better-auth"
import type { Kysely } from "kysely"
import { Redacted } from "effect"

export const AUTH_BASE_PATH = "/api/auth"

export interface AuthSettings {
  /** Origin the browser loads the app from, for example http://localhost:4173. */
  readonly baseURL: string
  readonly secret: Redacted.Redacted<string>
  /** Local state directory; the development mail outbox lives under it. */
  readonly dataDirectory: string
}

/**
 * Better Auth options for email and password accounts on SQLite.
 *
 * Sign-up creates the account and nothing else: no session until the address
 * is verified with a code. Better Auth's own sender stays unset, so it sends
 * nothing; the codes and their delivery are Somna's own (see service.ts).
 * Sign-in accepts existing passwords from 8 characters; new passwords are
 * held to 12 by the Somna endpoints.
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
    autoSignIn: false,
    requireEmailVerification: true,
    revokeSessionsOnPasswordReset: true,
    minPasswordLength: 8,
    maxPasswordLength: 128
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
  logger: { disabled: true },
  telemetry: { enabled: false }
})
