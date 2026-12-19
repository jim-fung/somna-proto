/**
 * Unsaved note drafts on this phone: the explore sections' words between
 * restarts. One row per dream and canonical note key, in the journal database
 * but beside every synced collection — nothing here is queued, sent, or read
 * by anything that reads notes. The whole payload is sealed with the
 * account's own key, and the row id is a hash, so no words and no note key
 * can be read from the table alone.
 */
import type { Database } from "@tursodatabase/database-wasm"
import { Schema } from "effect"
import { NoteDraftRow, type NoteDraft } from "./protocol.ts"
import { seal, unseal } from "./content.ts"
import { isSetAside, lifecycleOf, onDreamPurged } from "./lifecycle.ts"
import { JournalError } from "./errors.ts"
import { assertOwner, type Executor, type Tx } from "./store.ts"

const COLUMNS = "id, dream_id, draft"

/** The same row for one dream and one canonical key, whatever order a pair was opened in. */
const rowId = async (dreamId: string, key: string): Promise<string> => {
  const data = new TextEncoder().encode(JSON.stringify(["somna/note-draft/1", dreamId, key]))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data))
  return "draft:" + [...hash.slice(0, 20)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** The drafts of one dream, each naming the slot it belongs to. A row this key cannot open is skipped. */
export async function list(db: Executor, ownerId: string, dreamId: string): Promise<NoteDraftRow[]> {
  const rows: Array<{ id: string; dream_id: string; draft: string }> = await db.all(
    `SELECT ${COLUMNS} FROM note_drafts WHERE owner_id = ? AND dream_id = ? ORDER BY id`, ownerId, dreamId)
  const drafts: NoteDraftRow[] = []
  for (const row of rows) {
    try {
      const draft: unknown = JSON.parse(await unseal(ownerId, "note_drafts", row.id, "draft", row.draft))
      if (Schema.is(NoteDraftRow)(draft)) drafts.push(draft)
    } catch {
      // Left where it is: one unreadable row never hides the others.
    }
  }
  return drafts
}

/** Writes one draft over any earlier one for the same slot. */
export async function put(
  db: Database,
  epoch: number,
  ownerId: string,
  dreamId: string,
  key: string,
  draft: NoteDraft,
): Promise<void> {
  const id = await rowId(dreamId, key)
  const payload = { key, ...draft }
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      // A write that was on its way when its entry went is refused here: a
      // Recently Deleted or purged dream never gets a draft back, in the same
      // transaction that would have written it.
      if (isSetAside(await lifecycleOf(tx, ownerId, dreamId))) throw new JournalError("conflict")
      await tx.run(
        "INSERT OR REPLACE INTO note_drafts (owner_id, id, dream_id, draft) VALUES (?, ?, ?, ?)",
        ownerId,
        id,
        dreamId,
        await seal(ownerId, "note_drafts", id, "draft", JSON.stringify(payload)),
      )
    })
    .immediate()
}

/** Drops one draft. A slot with no row is already clear. */
export async function clear(db: Database, epoch: number, ownerId: string, dreamId: string, key: string): Promise<void> {
  const id = await rowId(dreamId, key)
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      await tx.run("DELETE FROM note_drafts WHERE owner_id = ? AND id = ?", ownerId, id)
    })
    .immediate()
}

// A dream deleted for good takes its drafts with it, inside the same transaction.
onDreamPurged(async (tx, ownerId, dreamId) => {
  await tx.run("DELETE FROM note_drafts WHERE owner_id = ? AND dream_id = ?", ownerId, dreamId)
})
