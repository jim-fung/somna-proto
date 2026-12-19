import { connect, type Transaction } from "@tursodatabase/database"
import { Effect, Schema } from "effect"
import type { Kysely } from "kysely"
import { randomUUID } from "node:crypto"
import { closeSync, openSync } from "node:fs"
import { join } from "node:path"
import { normalizeEmail } from "../../../../packages/auth/src/codes.ts"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import { migrate } from "../../../../packages/database/server/migrations.ts"
import { boundaryFailure } from "./ledger.ts"

const Account = Schema.Struct({
  format: Schema.Literal(1),
  id: Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/)),
  email: Schema.String.check(Schema.isBetweenLength(3, 254), Schema.isPattern(/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u))
})
type Account = typeof Account.Type

function validated(input: unknown) {
  const account = Schema.decodeUnknownSync(Account)(input, { onExcessProperty: "error" })
  if (account.email !== normalizeEmail(account.email)) throw boundaryFailure()
  return account
}

// The generation writer encrypts these bytes under its own per-owner key.
// No password, name, auth secret or device state is selected for backup.
export async function captureAccount(db: Kysely<DatabaseSchema>, owner: string): Promise<Buffer> {
  const row = await db.selectFrom("user").innerJoin("account", "account.userId", "user.id")
    .select(["user.id", "user.email"]).where("user.id", "=", owner).where("user.emailVerified", "=", 1)
    .where("account.providerId", "=", "credential").executeTakeFirst()
  if (!row) throw boundaryFailure()
  return Buffer.from(JSON.stringify(validated({ format: 1, id: row.id, email: row.email })))
}

export function readAccount(bytes: Buffer, owner: string) {
  if (bytes.length > 2048) throw boundaryFailure()
  const account = validated(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)))
  if (account.id !== owner) throw boundaryFailure()
  return account
}

/** Host loss only. The caller has authenticated every generation and checked
 * each identity against the owner of the journal in that same generation. */
export async function restoreAccounts(directory: string, accounts: readonly Account[]) {
  if (new Set(accounts.map(row => row.email)).size !== accounts.length ||
      new Set(accounts.map(row => row.id)).size !== accounts.length) throw boundaryFailure()

  const path = join(directory, "journal.db")
  closeSync(openSync(path, "wx", 0o600))
  const db = await connect(path)
  try {
    await Effect.runPromise(migrate(db))
    const now = new Date().toISOString()
    await db.transactionAsync(async (tx: Transaction) => {
      for (const { id, email } of accounts) {
        await tx.run('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)',
          [id, "Somna", email, now, now])
        // /somna/reset updates an existing credential after a fresh mail code.
        // A NULL password cannot authenticate via the ordinary sign-in route.
        await tx.run('INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt) VALUES (?, ?, ?, ?, NULL, ?, ?)',
          [randomUUID(), id, "credential", id, now, now])
      }
    }).immediate()
  } finally { await db.close() }
}
