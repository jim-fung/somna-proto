import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"

/**
 * Sealing of everything the journal keeps about an entry: values, conflict
 * proposals and receipts. AES-256-GCM under the server's master key, a fresh
 * IV for every sealing, and the row's identity as additional data so a sealed
 * value cannot be moved to another owner, entry, version or receipt.
 */

const FORMAT = 1
const IV_BYTES = 12
const TAG_BYTES = 16

export type JournalAad = ReadonlyArray<string>

const aadOf = (aad: JournalAad): Buffer => Buffer.from(aad.join("\u0000"), "utf8")

export const journalSeal = (key: Uint8Array, aad: JournalAad, plain: unknown): Uint8Array => {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(aadOf(aad))
  const body = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(plain), "utf8")), cipher.final()])
  return Buffer.concat([Buffer.from([FORMAT]), iv, cipher.getAuthTag(), body])
}

/** The one message a failure produces: fixed, and silent about the content. */
export const journalConflict = (): Error => new Error("conflict")

export const journalOpen = <T>(key: Uint8Array, aad: JournalAad, sealed: unknown): T => {
  const bytes = journalBytes(sealed)
  if (bytes === null || bytes.byteLength < 1 + IV_BYTES + TAG_BYTES || bytes[0] !== FORMAT) throw journalConflict()
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(bytes.subarray(1, 1 + IV_BYTES)))
    decipher.setAAD(aadOf(aad))
    decipher.setAuthTag(Buffer.from(bytes.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES)))
    const plain = Buffer.concat([
      decipher.update(Buffer.from(bytes.subarray(1 + IV_BYTES + TAG_BYTES))),
      decipher.final()
    ])
    return JSON.parse(plain.toString("utf8")) as T
  } catch {
    throw journalConflict()
  }
}

/** A stored BLOB as bytes, whichever shape the driver hands back. */
export const journalBytes = (value: unknown): Uint8Array | null =>
  value instanceof Uint8Array ? value : value instanceof ArrayBuffer ? new Uint8Array(value) : null
