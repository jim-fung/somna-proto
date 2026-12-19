import { createHmac, randomInt, timingSafeEqual } from "node:crypto"
import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../database/server/schema.ts"

/**
 * Verification and reset codes. Nothing readable is stored: the address and
 * the code each become a keyed digest, so the codes table alone cannot tell
 * an address, a code, or whether two rows belong to the same address without
 * the server secret.
 */

export type CodePurpose = "verify" | "reset"

type Db = Kysely<DatabaseSchema>

/** A code can be used for ten minutes. */
export const CODE_TTL_MS = 10 * 60 * 1000
/** A new code may be asked for half a minute after the last one. */
export const RESEND_COOLDOWN_MS = 30 * 1000
/** Wrong guesses a code survives before it dies. */
export const MAX_ATTEMPTS = 5

/** The one key every digest is made with, set when the Auth layer is built. */
let key: Buffer | null = null

export const configureCodes = (secret: string): void => {
  key = createHmac("sha256", secret).update("somna/codes/v1").digest()
}

/** Better Auth keeps addresses trimmed and lower-case; codes are keyed the same way. */
export const normalizeEmail = (email: string): string => email.trim().toLowerCase()

const keyed = (part: string, value: string): string => {
  if (key === null) throw new Error("codes are not configured")
  return createHmac("sha256", key).update(`${part}\u0000${value}`).digest("hex")
}

/** The digest an address is stored under. */
export const emailKey = (email: string): string => keyed("email", normalizeEmail(email))

const codeKey = (email: string, purpose: CodePurpose, code: string): string =>
  keyed("code", `${normalizeEmail(email)}\u0000${purpose}\u0000${code}`)

/** Six decimal digits, leading zeros kept. */
export const generateCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0")

const rowOf = (db: Db, email: string, purpose: CodePurpose) =>
  db.selectFrom("somna_code").selectAll().where("email_key", "=", emailKey(email)).where("purpose", "=", purpose)

const remove = (db: Db, email: string, purpose: CodePurpose) =>
  db.deleteFrom("somna_code").where("email_key", "=", emailKey(email)).where("purpose", "=", purpose).execute()

export type Issued = { readonly code: string; readonly expiresAt: number } | "cooldown"

/**
 * Stores a fresh code for the address, replacing any older one, and clears
 * codes that have expired. A request inside the cooldown gets nothing.
 */
export const issueCode = async (db: Db, email: string, purpose: CodePurpose, now: number): Promise<Issued> => {
  const existing = await rowOf(db, email, purpose).select("created_at").executeTakeFirst()
  if (existing !== undefined && now - existing.created_at < RESEND_COOLDOWN_MS) return "cooldown"

  const code = generateCode()
  const expiresAt = now + CODE_TTL_MS
  await db.deleteFrom("somna_code").where("expires_at", "<", now).execute()
  await db
    .insertInto("somna_code")
    .values({ email_key: emailKey(email), purpose, code_hash: codeKey(email, purpose, code), attempts: 0, expires_at: expiresAt, created_at: now })
    .onConflict((conflict) => conflict.columns(["email_key", "purpose"]).doUpdateSet({
      code_hash: codeKey(email, purpose, code), attempts: 0, expires_at: expiresAt, created_at: now
    }))
    .execute()
  return { code, expiresAt }
}

/**
 * Checks a code and spends it. A wrong or expired code counts against the
 * attempts; the right one is deleted with its row, so it works exactly once.
 */
export const consumeCode = async (db: Db, email: string, purpose: CodePurpose, code: string, now: number): Promise<boolean> => {
  const row = await rowOf(db, email, purpose).executeTakeFirst()
  if (row === undefined) return false
  if (row.expires_at <= now) {
    await remove(db, email, purpose)
    return false
  }
  const expected = Buffer.from(codeKey(email, purpose, code), "hex")
  const stored = Buffer.from(row.code_hash, "hex")
  if (expected.length === stored.length && timingSafeEqual(expected, stored)) {
    await remove(db, email, purpose)
    return true
  }
  const attempts = row.attempts + 1
  if (attempts >= MAX_ATTEMPTS) await remove(db, email, purpose)
  else {
    await db.updateTable("somna_code").set({ attempts }).where("email_key", "=", emailKey(email)).where("purpose", "=", purpose).execute()
  }
  return false
}

/** A delivery failure must never invalidate a code with a different purpose or a later issue. */
export const failDelivery = (db: Db, address: string, purpose: CodePurpose, expiresAt: number) =>
  db.deleteFrom("somna_code").where("email_key", "=", emailKey(address)).where("purpose", "=", purpose)
    .where("expires_at", "=", expiresAt).execute()

/** Forgets every code for an address. Called from the flow that deletes the account. */
export const forgetCodes = async (tx: Db, email: string): Promise<void> => {
  if (key === null) return
  await tx.deleteFrom("somna_code").where("email_key", "=", emailKey(email)).execute()
}
