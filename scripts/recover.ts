import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { readAccount, restoreAccounts } from "../apps/api/src/recovery/accounts.ts"
import { backups } from "../apps/api/src/recovery/backup.ts"
import { certify, evidence } from "../apps/api/src/recovery/epoch.ts"
import { boundaryFailure, durableWrite, recoveryPaths } from "../apps/api/src/recovery/ledger.ts"
import { openJournal } from "../apps/api/src/sync/journal.ts"
import { openAudio } from "../apps/api/src/sync/audio.ts"
import { syncKeys } from "../apps/api/src/sync/keys.ts"
import { PART_BYTES } from "../packages/domain/src/sync.ts"

function quarantine(root: string, destination: string, host: boolean) {
  const protectedPaths = Object.values(recoveryPaths(root)).map(path => realpathSync(path))
  if (host) {
    const { SOMNA_BACKUP_DIR, SOMNA_RECOVERY_DIR, SOMNA_WITNESS_DIR, SOMNA_SYNC_KEY, SOMNA_DATA_DIR } = process.env
    if (!SOMNA_BACKUP_DIR || !SOMNA_RECOVERY_DIR || !SOMNA_WITNESS_DIR) throw boundaryFailure()
    if (SOMNA_SYNC_KEY === undefined) {
      if (!SOMNA_DATA_DIR) throw boundaryFailure()
      protectedPaths.push(realpathSync(root))
    }
    if (protectedPaths.some((a, i) => protectedPaths.some((b, j) => i !== j && (a === b || a.startsWith(b + "/"))))) {
      throw boundaryFailure()
    }
  }
  const target = resolve(destination)
  const parent = realpathSync(dirname(target))
  if (existsSync(target) || protectedPaths.some(path => parent === path || parent.startsWith(path + "/"))) {
    throw new Error("Choose a new, empty destination outside the archive and recovery paths.")
  }
  const staging = mkdtempSync(join(parent, "." + basename(target) + "-quarantine-"))
  if (host) durableWrite(join(staging, "host-restore"), "1")
  return { target, staging }
}

function coldKeys(root: string, staging: string) {
  // Never create a replacement master or modify the operator's key directory.
  if (process.env.SOMNA_SYNC_KEY !== undefined) return syncKeys(staging)
  const master = readFileSync(join(root, "sync.key"))
  if (master.length !== 32) throw boundaryFailure()
  try {
    process.env.SOMNA_SYNC_KEY = master.toString("hex")
    return syncKeys(staging)
  } finally {
    delete process.env.SOMNA_SYNC_KEY
    master.fill(0)
  }
}

async function run() {
  const started = performance.now()
  const [mode, destination, ...extra] = process.argv.slice(2)
  const host = mode === "host"
  if (extra.length || !(mode === "verify" && !destination || (mode === "stage" || host) && destination)) {
    throw new Error("Usage: bun run recover verify | bun run recover stage NEW_DIRECTORY | bun run recover host NEW_DIRECTORY")
  }
  const root = resolve(process.env.SOMNA_DATA_DIR || ".somna")
  if (!host && !existsSync(join(root, "sync.check"))) throw boundaryFailure()
  const output = destination ? quarantine(root, destination, host) : null
  const keys = host ? coldKeys(root, output!.staging) : syncKeys(root)
  const archive = backups(root, keys.recovery)
  const inventory = evidence(root, keys.recovery)

  // The host restore creates an isolated account store. Only identities
  // with authenticated checkpoints may be included in that new store.
  const candidates: string[] = []
  const quarantined: string[] = []
  let closed = 0
  const checkpoints = new Map<string, number>()
  for (const account of archive.accounts()) {
    const boundary = archive.read(account)
    if (boundary.closed) closed++
    else if (!boundary.current) quarantined.push(account)
    else {
      candidates.push(account)
      checkpoints.set(account, boundary.current.savedAt)
    }
  }
  for (const account of quarantined) console.warn("QUARANTINED", account, "No current checkpoint. Older generations are ineligible.")
  const report = (action: string) => {
    for (const [account, savedAt] of checkpoints) console.log(action, account, new Date(savedAt).toISOString())
  }
  const totals = { dreams: 0, recordings: 0 }
  if (!output) {
    for (const account of candidates) {
      const status = await archive.inspect(account)
      totals.dreams += status.dreams
      totals.recordings += status.recordings
    }
    if (inventory !== evidence(root, keys.recovery)) throw boundaryFailure()
    report("VERIFIED")
    console.log("Verified latest recovery checkpoints", {
      verified: candidates.length, quarantined: quarantined.length, closed,
      dreams: totals.dreams, recordings: totals.recordings
    })
    if (quarantined.length) process.exitCode = 1
    return
  }
  const { staging, target } = output
  // Quarantine is an explicit operator step. Nothing quarantined is restored
  // silently, and nothing about the pending owner is deleted.
  if (quarantined.length && !host) {
    rmSync(staging, { recursive: true, force: true })
    throw new Error("Restore refused. Partial recovery requires a separate host identity store.")
  }
  if (quarantined.length && process.env.SOMNA_ALLOW_QUARANTINE !== "1") {
    rmSync(staging, { recursive: true, force: true })
    throw new Error("Restore refused: " + quarantined.length + " owner(s) are quarantined above. " +
      "Re-run with SOMNA_ALLOW_QUARANTINE=1 to restore only the " + candidates.length +
      " owner(s) with a current generation.")
  }
  if (!candidates.length) {
    rmSync(staging, { recursive: true, force: true })
    throw new Error("Restore refused: no owner has a verifiable current generation. Nothing was restored.")
  }
  const store = host ? join(staging, "store") : staging
  if (host) mkdirSync(store, { mode: 0o700 })
  const identities: Array<ReturnType<typeof readAccount>> = []
  const journal = await openJournal(join(store, "dreams.db"), keys.journal)
  const audio = await openAudio(join(store, "audio.db"), keys.audio)
  let recovered = 0
  try {
    // Change numbers are shared across accounts. Import every original row
    // before expiry can allocate a number another account already owns.
    for (const account of candidates) {
      const status = await archive.inspect(account, async snapshot => {
        if (host) identities.push(readAccount(archive.generation(account).read("account.bin"), snapshot.owner))
        await journal.snapshots.importIntoEmpty(snapshot)
      })
      totals.dreams += status.dreams
      totals.recordings += status.recordings
    }
    await journal.sweep()
    for (const account of candidates) {
      await archive.inspect(account, async (snapshot, read) => {
        const owner = snapshot.owner
        if (!(await journal.settings(owner)).policy.backupAudio) {
          if (snapshot.media.length) throw boundaryFailure()
          return
        }
        for (const [index, item] of snapshot.media.entries()) {
          const row = await journal.get(owner, item.id)
          if (row?.life?.audioExpired) continue
          if (!row?.ready || row.wiped || row.life?.trash || row.life?.purged || row.recording?.bytes !== item.bytes) throw boundaryFailure()
          const { transfer } = await audio.manifest(owner, item.id, item.bytes, item.sha256)
          for (let seq = 0; seq * PART_BYTES < item.bytes; seq++) {
            await audio.put(owner, item.id, transfer, seq, read(index, seq))
          }
          await audio.complete(owner, item.id, transfer)
          recovered++
        }
      })
    }
    await journal.sweep()
    await audio.sweep(async (owner, id) => (await journal.get(owner, id))?.ready === true)
  } finally {
    await audio.close()
    await journal.close()
  }
  if (host) await restoreAccounts(staging, identities)
  if (inventory !== evidence(root, keys.recovery) || existsSync(target)) throw boundaryFailure()
  if (host) certify(store, keys.recovery, inventory, true)
  else certify(store, keys.recovery, inventory)
  renameSync(staging, target)
  report("STAGED")
  console.log("Recovery staged in a separate directory. Live stores are unchanged.", {
    staged: candidates.length, quarantined: quarantined.length, closed,
    dreamsInArchive: totals.dreams, recordingsInArchive: totals.recordings, recordingsRestored: recovered,
    passwordResetRequired: host, elapsedMs: Math.ceil(performance.now() - started)
  })
}

try { await run() }
catch (error) {
  const message = error instanceof Error && /^(Usage:|Choose a new|Restore refused)/.test(error.message) ? error.message
    : "Recovery blocked. Check the key, independent removal history, backup integrity, free space and destination."
  console.error(message)
  process.exitCode = 1
}
