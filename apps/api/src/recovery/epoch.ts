import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, openSync, readFileSync, readSync, renameSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { open, seal } from "../sync/keys.ts"
import { boundaryFailure, durableWrite, recoveryLedger } from "./ledger.ts"

export function evidence(directory: string, key: Uint8Array) {
  const ledger = recoveryLedger(directory, key)
  // Every owner contributes its chain digest, including an owner whose latest
  // checkpoint is pending: an ordinary edit invalidates the current generation
  // before its replacement is committed. That owner is quarantined by the
  // restore tool instead of obstructing every other owner, while its digest
  // still detects any ledger movement during the restore.
  return JSON.stringify(ledger.accounts().map(account => {
    const boundary = ledger.read(account)
    if (!boundary.seq) throw boundaryFailure()
    return [account, boundary.digest]
  }))
}

// Turso can leave committed pages in the WAL after close. Authenticate both
// databases and their journals together before opening either on first use.
function fingerprints(path: string, names = ["dreams.db", "dreams.db-wal", "audio.db", "audio.db-wal"]) {
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  return names.map(name => {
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

const accountFiles = (path: string) => fingerprints(path, ["journal.db", "journal.db-wal"])

// Opening Turso can change its WAL. Check a quarantined account database
// before constructing the Auth layer, including the first attempted boot.
export function checkHostAccounts(directory: string, key: Uint8Array) {
  if (!existsSync(join(directory, "host-restore"))) return
  const path = resolve(process.env.SOMNA_STORE_DIR || directory)
  if (!process.env.SOMNA_WITNESS_DIR || path === directory) throw boundaryFailure()
  const marker = join(directory, "active-store.seal")
  if (existsSync(marker)) {
    const active = open(key, "active", readFileSync(marker)).toString()
    const { epoch } = JSON.parse(open(key, "restore", readFileSync(join(path, "restore.seal"))).toString())
    if (active === JSON.stringify([path, epoch]) && existsSync(join(path, "adopted"))) return
    // A replacement for a previously adopted store also needs the original
    // account root. It must not be used to adopt another host's accounts.
    if (!existsSync(join(directory, "store", "adopted"))) throw boundaryFailure()
  }
  if (path !== join(directory, "store")) {
    if (existsSync(marker)) return
    throw boundaryFailure()
  }
  const data = JSON.parse(open(key, "restore", readFileSync(join(path, "restore.seal"))).toString())
  if (JSON.stringify(data.accounts) !== JSON.stringify(accountFiles(directory)) ||
      data.inventory !== evidence(directory, key)) throw boundaryFailure()
}

export function certify(path: string, key: Uint8Array, inventory: string, host = false) {
  const epoch = randomUUID()
  const manifest = { epoch, inventory, files: fingerprints(path), ...(host ? { accounts: accountFiles(dirname(path)) } : {}) }
  durableWrite(join(path, "restore.seal"), seal(key, "restore", Buffer.from(JSON.stringify(manifest))))
  return epoch
}

export function storeLocation(directory: string, key: Uint8Array) {
  const path = resolve(process.env.SOMNA_STORE_DIR || directory)
  const marker = join(directory, "active-store.seal")
  const active = existsSync(marker) ? open(key, "active", readFileSync(marker)).toString() : ""
  if (path === directory) {
    if (active || existsSync(join(directory, "host-restore"))) throw boundaryFailure()
    return { path, epoch: "initial", adopted: false }
  }
  if (!["dreams.db", "audio.db", "restore.seal"].every(name => existsSync(join(path, name)))) throw boundaryFailure()
  const { epoch, inventory, files, accounts } = JSON.parse(open(key, "restore", readFileSync(join(path, "restore.seal"))).toString())
  const identity = JSON.stringify([path, epoch])
  if (active !== identity) {
    if (accounts && (!existsSync(join(directory, "host-restore")) || path !== join(directory, "store"))) throw boundaryFailure()
    if (inventory !== evidence(directory, key) || existsSync(join(path, "adopted"))) throw boundaryFailure()
    if (JSON.stringify(files) !== JSON.stringify(fingerprints(path))) throw boundaryFailure()
    durableWrite(join(path, "adopted"), epoch)
    const temp = marker + "." + randomUUID()
    durableWrite(temp, seal(key, "active", Buffer.from(identity)))
    renameSync(temp, marker)
  }
  return { path, epoch: String(epoch), adopted: active !== identity }
}
