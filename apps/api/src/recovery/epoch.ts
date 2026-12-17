import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, renameSync } from "node:fs"
import { join, resolve } from "node:path"
import { open, seal } from "../sync/keys.ts"
import { boundaryFailure, durableWrite, recoveryLedger } from "./ledger.ts"

export function evidence(directory: string, key: Uint8Array) {
  const ledger = recoveryLedger(directory, key)
  return JSON.stringify(ledger.accounts().map(account => {
    const boundary = ledger.read(account)
    if (!boundary.current) throw boundaryFailure()
    return [account, boundary.digest]
  }))
}

// Staging never changes the active store. First adoption requires that the
// independent removal record is still exactly the one used during recovery.
export function certify(path: string, key: Uint8Array, inventory: string) {
  const epoch = randomUUID()
  durableWrite(join(path, "restore.seal"), seal(key, "restore", Buffer.from(JSON.stringify({ epoch, inventory }))))
  return epoch
}

export function storeLocation(directory: string, key: Uint8Array) {
  const path = resolve(process.env.SOMNA_STORE_DIR || directory)
  const marker = join(directory, "active-store.seal")
  const active = existsSync(marker) ? open(key, "active", readFileSync(marker)).toString() : ""
  if (path === directory) {
    if (active) throw boundaryFailure()
    return { path, epoch: "initial" }
  }
  if (!["dreams.db", "audio.db", "restore.seal"].every(name => existsSync(join(path, name)))) throw boundaryFailure()
  const { epoch, inventory } = JSON.parse(open(key, "restore", readFileSync(join(path, "restore.seal"))).toString())
  const identity = JSON.stringify([path, epoch])
  if (active !== identity) {
    if (inventory !== evidence(directory, key) || existsSync(join(path, "adopted"))) throw boundaryFailure()
    durableWrite(join(path, "adopted"), epoch)
    const temp = marker + "." + randomUUID()
    durableWrite(temp, seal(key, "active", Buffer.from(identity)))
    renameSync(temp, marker)
  }
  return { path, epoch: String(epoch) }
}
