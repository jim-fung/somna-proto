import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync } from "node:fs"
import { join, resolve } from "node:path"
import { open, seal } from "../sync/keys.ts"
import { boundaryFailure, durableWrite, recoveryLedger } from "./ledger.ts"

export function evidence(directory: string, key: Uint8Array) {
  const ledger = recoveryLedger(directory, key)
  return JSON.stringify(ledger.accounts().map(account => {
    const boundary = ledger.read(account)
    if (!boundary.current && !boundary.closed) throw boundaryFailure()
    return [account, boundary.digest]
  }))
}

// Turso can leave committed pages in the WAL after close. Authenticate both
// databases and their journals together before opening either on first use.
function fingerprints(path: string) {
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  return ["dreams.db", "dreams.db-wal", "audio.db", "audio.db-wal"].map(name => {
    const file = join(path, name)
    if (name.endsWith("-wal") && !existsSync(file)) return null
    const hash = createHash("sha256")
    const fd = openSync(file, "r")
    try {
      for (;;) {
        const size = readSync(fd, buffer, 0, buffer.length, null)
        if (!size) break
        hash.update(buffer.subarray(0, size))
      }
    } finally { closeSync(fd) }
    return hash.digest("hex")
  })
}

export function certify(path: string, key: Uint8Array, inventory: string) {
  const epoch = randomUUID()
  const manifest = { epoch, inventory, files: fingerprints(path) }
  durableWrite(join(path, "restore.seal"), seal(key, "restore", Buffer.from(JSON.stringify(manifest))))
  return epoch
}

export function storeLocation(directory: string, key: Uint8Array) {
  const path = resolve(process.env.SOMNA_STORE_DIR || directory)
  const marker = join(directory, "active-store.seal")
  const active = existsSync(marker) ? open(key, "active", readFileSync(marker)).toString() : ""
  if (path === directory) {
    if (active) throw boundaryFailure()
    return { path, epoch: "initial", adopted: false }
  }
  if (!["dreams.db", "audio.db", "restore.seal"].every(name => existsSync(join(path, name)))) throw boundaryFailure()
  const { epoch, inventory, files } = JSON.parse(open(key, "restore", readFileSync(join(path, "restore.seal"))).toString())
  const identity = JSON.stringify([path, epoch])
  if (active !== identity) {
    if (inventory !== evidence(directory, key) || existsSync(join(path, "adopted"))) throw boundaryFailure()
    if (JSON.stringify(files) !== JSON.stringify(fingerprints(path))) throw boundaryFailure()
    durableWrite(join(path, "adopted"), epoch)
    const temp = marker + "." + randomUUID()
    durableWrite(temp, seal(key, "active", Buffer.from(identity)))
    renameSync(temp, marker)
  }
  return { path, epoch: String(epoch), adopted: active !== identity }
}
