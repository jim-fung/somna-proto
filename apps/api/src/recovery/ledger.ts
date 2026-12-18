import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto"
import {
  appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync
} from "node:fs"
import { join, resolve } from "node:path"
import { open, seal } from "../sync/keys.ts"

export type Generation = {
  id: string
  savedAt: number
  key: string
  dreams: number
  recordings: number
}
export type Boundary = { seq: number; digest: string; current: Generation | null; closed?: boolean }
export type Reason = "entry" | "trash" | "restore" | "purge" | "wipe" | "retention" | "expiry" | "checkpoint" | "closing" | "closed"

const ensure = (path: string) => mkdirSync(path, { mode: 0o700, recursive: true })
export const boundaryFailure = () => new Error("Recovery evidence missing or inconsistent. Keep the restore isolated.")
const syncDir = (path: string) => {
  const descriptor = openSync(path, "r")
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}
export function durableWrite(path: string, value: Uint8Array | string) {
  writeFileSync(path, value, { flag: "wx", mode: 0o600 })
  const descriptor = openSync(path, "r")
  try { fsyncSync(descriptor) } finally { closeSync(descriptor) }
}

export function recoveryPaths(directory: string) {
  const archives = resolve(process.env.SOMNA_BACKUP_DIR || join(directory, "backups"))
  const authority = resolve(process.env.SOMNA_RECOVERY_DIR || join(directory, "recovery"))
  if (archives === authority || archives.startsWith(authority + "/") || authority.startsWith(archives + "/")) {
    throw boundaryFailure()
  }
  return { archives, authority }
}

// The append-only log contains no data keys. Only the authenticated, replaceable
// head can unlock the latest generation. Never restore either from an archive.
export function recoveryLedger(directory: string, key: Uint8Array) {
  const { archives, authority } = recoveryPaths(directory)
  const tag = (owner: string) => createHmac("sha256", key).update("account/" + owner).digest("hex")
  const log = (account: string) => join(authority, account + ".events")
  const head = (account: string) => join(authority, account + ".head")
  const folder = (account: string) => join(archives, account)
  const location = (account: string, id: string) => {
    if (!/^[\da-f]{64}$/.test(account) || !/^[\da-f-]{36}$/.test(id)) throw boundaryFailure()
    return join(folder(account), id)
  }
  const digest = (line: string) => createHash("sha256").update(line).digest("hex")
  const read = (account: string): Boundary => {
    if (!existsSync(head(account))) {
      if (existsSync(log(account)) || existsSync(folder(account))) throw boundaryFailure()
      return { seq: 0, digest: "", current: null }
    }
    const result = JSON.parse(open(key, account, readFileSync(head(account))).toString()) as Boundary
    const lines = readFileSync(log(account), "utf8").split("\n")
    if (lines.pop() !== "" || lines.length !== result.seq || !result.seq) throw boundaryFailure()
    let last = ""
    for (const [i, line] of lines.entries()) {
      const row = JSON.parse(line)
      if (row.seq !== i + 1 || row.last !== last || row.account !== account) throw boundaryFailure()
      last = digest(line)
    }
    if (last !== result.digest) throw boundaryFailure()
    return result
  }

  function publish(account: string, reason: Reason, current: Generation | null, expected: Boundary) {
    const old = read(account)
    if (old.closed || old.digest !== expected.digest) throw boundaryFailure()
    ensure(authority)
    const seq = old.seq + 1
    const line = JSON.stringify({ account, seq, last: old.digest, reason, id: current?.id ?? null, at: Date.now() })
    const next = { seq, digest: digest(line), current, closed: reason === "closed" }
    const temp = head(account) + "." + randomUUID()
    durableWrite(temp, seal(key, account, Buffer.from(JSON.stringify(next))))
    const fd = openSync(log(account), "a", 0o600)
    try {
      appendFileSync(fd, line + "\n")
      fsyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temp, head(account))
    syncDir(authority)
    if (old.current && old.current.id !== current?.id) {
      rmSync(location(account, old.current.id), { recursive: true, force: true })
    }
    return next
  }

  function block(owner: string, reason: Reason) {
    const account = tag(owner)
    publish(account, reason, null, read(account))
  }

  // Keep the terminal high-water mark outside restorable data. Its presence
  // both denies stale restores and lets other accounts recover normally.
  function retire(owner: string) {
    const account = tag(owner)
    if (!read(account).closed) block(owner, "closed")
    ensure(archives)
    if (!/^[\da-f]{64}$/.test(account)) throw boundaryFailure()
    rmSync(folder(account), { recursive: true, force: true })
  }

  function start(owner: string) {
    const account = tag(owner)
    if (!read(account).seq) block(owner, "checkpoint")
    const expected = read(account)
    if (expected.closed) throw boundaryFailure()
    const id = randomUUID()
    const secret = randomBytes(32)
    const path = location(account, id)
    ensure(path)
    function write(name: string, bytes: Uint8Array) {
      durableWrite(join(path, name), seal(secret, JSON.stringify([account, id, name]), bytes))
    }
    function commit(summary: Pick<Generation, "dreams" | "recordings">) {
      syncDir(path)
      syncDir(folder(account))
      const current = { ...summary, id, savedAt: Date.now(), key: secret.toString("hex") }
      publish(account, "checkpoint", current, expected)
      return current
    }
    function abort() {
      if (read(account).current?.id !== id) rmSync(path, { recursive: true, force: true })
    }
    return { write, commit, abort }
  }

  function generation(account: string) {
    const { current } = read(account)
    if (!current) throw boundaryFailure()
    const secret = Buffer.from(current.key, "hex")
    const path = location(account, current.id)
    return {
      current,
      read(name: string) {
        return open(secret, JSON.stringify([account, current.id, name]), readFileSync(join(path, name)))
      }
    }
  }

  function accounts() {
    const tags = new Set<string>()
    for (const name of readdirSync(authority)) if (/^[\da-f]{64}\.(head|events)$/.test(name)) tags.add(name.slice(0, 64))
    for (const name of readdirSync(archives)) if (/^[\da-f]{64}$/.test(name)) tags.add(name)
    if (!tags.size) throw boundaryFailure()
    return [...tags].sort()
  }

  return { tag, read, block, retire, start, generation, accounts }
}
