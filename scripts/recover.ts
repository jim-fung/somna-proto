import { existsSync, mkdtempSync, renameSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { backups } from "../apps/api/src/recovery/backup.ts"
import { certify, evidence } from "../apps/api/src/recovery/epoch.ts"
import { boundaryFailure, recoveryPaths } from "../apps/api/src/recovery/ledger.ts"
import { openJournal } from "../apps/api/src/sync/journal.ts"
import { openAudio } from "../apps/api/src/sync/audio.ts"
import { syncKeys } from "../apps/api/src/sync/keys.ts"
import { PART_BYTES } from "../packages/domain/src/sync.ts"

async function run() {
  const [mode, destination, ...extra] = process.argv.slice(2)
  if (extra.length || !(mode === "verify" && !destination || mode === "stage" && destination)) {
    throw new Error("Usage: bun run recover verify | bun run recover stage NEW_DIRECTORY")
  }
  const root = resolve(process.env.SOMNA_DATA_DIR || ".somna")
  if (!existsSync(join(root, "sync.check"))) throw boundaryFailure()
  const keys = syncKeys(root)
  const archive = backups(root, keys.recovery)
  const inventory = evidence(root, keys.recovery)
  const accounts = archive.accounts().filter(account => !archive.read(account).closed)
  const totals = { accounts: accounts.length, dreams: 0, recordings: 0 }
  if (mode === "verify") {
    for (const account of accounts) {
      const status = await archive.inspect(account)
      totals.dreams += status.dreams
      totals.recordings += status.recordings
    }
    if (inventory !== evidence(root, keys.recovery)) throw boundaryFailure()
    console.log("Verified latest recovery checkpoints", totals)
    return
  }
  const target = resolve(destination!)
  if (existsSync(target) || Object.values(recoveryPaths(root)).some(path => target.startsWith(path + "/"))) {
    throw new Error("Choose a new, empty destination outside the archive and recovery paths.")
  }
  const staging = mkdtempSync(join(dirname(target), "." + basename(target) + "-quarantine-"))
  const journal = await openJournal(join(staging, "dreams.db"), keys.journal)
  const audio = await openAudio(join(staging, "audio.db"), keys.audio)
  let recovered = 0
  try {
    // Change numbers are shared across accounts. Import every original row
    // before expiry can allocate a number another account already owns.
    for (const account of accounts) {
      const status = await archive.inspect(account, snapshot => journal.snapshots.importIntoEmpty(snapshot))
      totals.dreams += status.dreams
      totals.recordings += status.recordings
    }
    await journal.sweep()
    for (const account of accounts) {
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
  if (inventory !== evidence(root, keys.recovery) || existsSync(target)) throw boundaryFailure()
  certify(staging, keys.recovery, inventory)
  renameSync(staging, target)
  console.log("Recovery staged in a separate directory. Live stores are unchanged.", {
    accounts: totals.accounts, dreamsInArchive: totals.dreams, recordingsInArchive: totals.recordings, recordingsRestored: recovered
  })
}

try { await run() }
catch (error) {
  const message = error instanceof Error && /^(Usage:|Choose a new)/.test(error.message) ? error.message
    : "Recovery blocked. Check the key, independent removal history, backup integrity, free space and destination."
  console.error(message)
  process.exitCode = 1
}
