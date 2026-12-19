import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import { captureAccount, readAccount } from "./accounts.ts"
import { createHash } from "node:crypto"
import { Schema } from "effect"
import type { BackupStatus, PolicyState } from "../../../../packages/domain/src/retention.ts"
import { PART_BYTES, type ChangePage } from "../../../../packages/domain/src/sync.ts"
import type { openAudio } from "../sync/audio.ts"
import { boundaryFailure, recoveryLedger, type Generation } from "./ledger.ts"
import { Snapshot, type Entry, type SnapshotStore } from "./snapshot.ts"

export type Audio = Awaited<ReturnType<typeof openAudio>>
type Journal = {
  snapshots: SnapshotStore
  changes(owner: string, after: number): Promise<ChangePage>
  settings(owner: string): Promise<PolicyState>
}
const empty = (state: BackupStatus["state"]): BackupStatus => ({
  state, savedAt: 0, dreams: 0, recordings: 0, verified: false
})
const ready = (generation: Generation, verified = false): BackupStatus => ({
  state: "ready", savedAt: generation.savedAt, dreams: generation.dreams, recordings: generation.recordings, verified
})
const partName = (index: number, seq: number) => index + "-" + seq + ".part"

export function backups(directory: string, key: Uint8Array, identities?: Kysely<DatabaseSchema>) {
  const ledger = recoveryLedger(directory, key)
  function status(owner: string): BackupStatus {
    try {
      const account = ledger.tag(owner)
      const boundary = ledger.read(account)
      if (!boundary.current) return empty(boundary.seq ? "pending" : "none")
      // Even the fast status check authenticates the inventory.
      ledger.generation(account).read("journal.bin")
      return ready(boundary.current)
    } catch { return empty("blocked") }
  }

  // Yield only outside transactions. Each pause rechecks whether the source
  // changed. The recovery ledger also compares generations at publication.
  async function create(owner: string, journal: Journal, audio: Audio, pause: () => Promise<void> = async () => {}) {
    const { policy } = await journal.settings(owner)
    const writer = ledger.start(owner)
    try {
      const media: Entry[] = []
      let cursor = 0
      let dreams = 0
      for (;;) {
        await pause()
        const page = await journal.changes(owner, cursor)
        for (const row of page.records) {
          if (row.dream && !row.life?.purged) dreams++
          if (!policy.backupAudio || !row.ready || !row.recording || row.life?.audioExpired ||
            row.wiped || row.life?.trash || row.life?.purged) continue
          if (row.life?.audioExpiresAt && row.life.audioExpiresAt <= Date.now()) continue
          const { bytes, transfer, sha256, missing } = await audio.manifest(owner, row.id, row.recording.bytes)
          if (missing.length) throw boundaryFailure()
          const hash = createHash("sha256")
          for (let seq = 0; seq * PART_BYTES < bytes; seq++) {
            await pause()
            const part = await audio.download(owner, row.id, transfer, seq)
            hash.update(part)
            writer.write(partName(media.length, seq), part)
          }
          if (hash.digest("hex") !== sha256) throw boundaryFailure()
          media.push({ id: row.id, bytes, sha256 })
        }
        if (!page.more) break
        if (page.cursor <= cursor) throw boundaryFailure()
        cursor = page.cursor
      }
      await pause()
      const snapshot = Schema.decodeUnknownSync(Snapshot)({
        format: 1, savedAt: Date.now(), owner, media, tables: await journal.snapshots.capture(owner)
      })
      await pause()
      if (identities) writer.write("account.bin", await captureAccount(identities, owner))
      writer.write("journal.bin", Buffer.from(JSON.stringify(snapshot)))
      return ready(writer.commit({ dreams, recordings: media.length, identity: !!identities }))
    } catch (error) {
      writer.abort()
      throw error
    }
  }

  // Verify every part before exposing any recovered data. An optional receiver
  // is used only for the quarantined, newly created destination.
  async function inspect(account: string, receiver?: (snapshot: Snapshot, read: (index: number, seq: number) => Buffer) => Promise<void>,
    pause?: () => Promise<void>) {
    const generation = ledger.generation(account)
    const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(generation.read("journal.bin").toString()))
    if (ledger.tag(snapshot.owner) !== account || snapshot.media.length !== generation.current.recordings) throw boundaryFailure()
    if (generation.current.identity) readAccount(generation.read("account.bin"), snapshot.owner)
    const read = (index: number, seq: number) => generation.read(partName(index, seq))
    for (const [index, item] of snapshot.media.entries()) {
      const hash = createHash("sha256")
      for (let seq = 0; seq * PART_BYTES < item.bytes; seq++) {
        if (pause) await pause()
        const part = read(index, seq)
        if (part.length !== Math.min(PART_BYTES, item.bytes - seq * PART_BYTES)) throw boundaryFailure()
        hash.update(part)
      }
      if (hash.digest("hex") !== item.sha256) throw boundaryFailure()
    }
    await receiver?.(snapshot, read)
    if (ledger.read(account).current?.id !== generation.current.id) throw boundaryFailure()
    return ready(generation.current, true)
  }
  async function verify(owner: string, pause?: () => Promise<void>) {
    try { return await inspect(ledger.tag(owner), undefined, pause) }
    catch { return empty("blocked") }
  }
  // Read only the authenticated active inventory, never restore its audio.
  function audioInventory(owner: string) {
    try {
      const account = ledger.tag(owner)
      const boundary = ledger.read(account)
      if (!boundary.current) return boundary.seq ? "pending" as const : "none" as const
      const generation = ledger.generation(account)
      const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(generation.read("journal.bin").toString()))
      if (snapshot.owner !== owner || snapshot.media.length !== generation.current.recordings) throw boundaryFailure()
      return new Set(snapshot.media.map(m => m.id))
    } catch { return "blocked" as const }
  }
  return { status, create, verify, inspect, audioInventory, ...ledger }
}
