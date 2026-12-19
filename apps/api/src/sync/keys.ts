import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Never use the session signing secret as a data key. A restart without the
// existing master must fail before any replacement ciphertext can be written.
export function syncKeys(directory: string) {
  const path = join(directory, "sync.key")
  const configured = process.env.SOMNA_SYNC_KEY
  if (configured !== undefined && !/^[0-9a-f]{64}$/i.test(configured)) throw new Error("Invalid SOMNA_SYNC_KEY")
  if (!configured && !existsSync(path)) {
    if (["sync.check", "active-store.seal", "dreams.db", "audio.db"].some((file) => existsSync(join(directory, file)))) {
      throw new Error("Missing sync key")
    }
    writeFileSync(path, randomBytes(32), { flag: "wx", mode: 0o600 })
  }
  const master = configured ? Buffer.from(configured, "hex") : readFileSync(path)
  if (master.length !== 32) throw new Error("Invalid sync key")
  const derive = (use: string) => createHmac("sha256", master).update("somna/v1/" + use).digest()
  const check = join(directory, "sync.check")
  if (!existsSync(check)) writeFileSync(check, derive("check"), { flag: "wx", mode: 0o600 })
  if (!readFileSync(check).equals(derive("check"))) throw new Error("Wrong sync key")
  return { journal: derive("journal"), audio: derive("audio"), recovery: derive("recovery"), reminders: derive("reminders") }
}

export function seal(key: Uint8Array, aad: string, value: Uint8Array) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  cipher.setAAD(Buffer.from(aad))
  return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()])
}

export function open(key: Uint8Array, aad: string, value: Uint8Array) {
  const bytes = Buffer.from(value)
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(aad))
  cipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()])
}
