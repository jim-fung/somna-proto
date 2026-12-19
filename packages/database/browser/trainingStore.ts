/**
 * The trainer collection on this phone: routines, practice, answers and
 * invitations. Every change is made here first, in the journal database, and
 * queued for the server per item. The page's coordinator sends what is
 * pending and feeds back the server's snapshot and its answers.
 *
 * An item waiting to be sent keeps the server version it was built on, even
 * when a later change replaces it. That way the server can tell whether the
 * two devices changed the same item, instead of one silently winning.
 */
import type { Database } from "@tursodatabase/database-wasm"
import { unlinkDream, type TrainingEdit, type TrainingItem, type TrainingRecord } from "../../domain/src/training.ts"
import { onDreamPurged } from "./lifecycle.ts"
import { readFields, seal, unseal } from "./content.ts"
import { assertOwner, type Executor, type Tx } from "./store.ts"

interface ItemRow {
  id: string
  kind: string
  at: number
  updated_at: number
  technique: string | null
  dream_id: string | null
  session_id: string | null
  outcome: string | null
  note: string | null
  values_json: string | null
  frequency: string | null
  enabled: number | null
  end_at: number | null
  deleted: number
}

/** The server's version of an item, the edit waiting for it, and a proposal the server kept aside. */
interface MetaRow {
  version: number
  operation_id: string | null
  base: number | null
  resolve: number
  conflict: string | null
}

const COLUMNS =
  "id, kind, at, updated_at, technique, dream_id, session_id, outcome, note, values_json, frequency, enabled, end_at, deleted"

const toItem = (row: ItemRow): TrainingItem => ({
  id: row.id,
  kind: row.kind as TrainingItem["kind"],
  at: row.at,
  updatedAt: row.updated_at,
  ...(row.technique === null ? {} : { technique: row.technique as NonNullable<TrainingItem["technique"]> }),
  ...(row.dream_id === null ? {} : { dreamId: row.dream_id }),
  ...(row.session_id === null ? {} : { sessionId: row.session_id }),
  ...(row.outcome === null ? {} : { outcome: row.outcome }),
  ...(row.note === null ? {} : { note: row.note }),
  ...(row.values_json === null ? {} : { values: JSON.parse(row.values_json) as ReadonlyArray<string> }),
  ...(row.frequency === null ? {} : { frequency: row.frequency as NonNullable<TrainingItem["frequency"]> }),
  ...(row.enabled === null ? {} : { enabled: row.enabled === 1 }),
  ...(row.end_at === null ? {} : { endAt: row.end_at }),
  ...(row.deleted === 1 ? { deleted: true } : {}),
})

/** One fixed order for comparing items, whatever order their fields arrived in. */
const canonical = (item: TrainingItem): string =>
  JSON.stringify([
    item.id,
    item.kind,
    item.at,
    item.updatedAt,
    item.technique ?? null,
    item.dreamId ?? null,
    item.sessionId ?? null,
    item.outcome ?? null,
    item.note ?? null,
    item.values ?? null,
    item.frequency ?? null,
    item.enabled ?? null,
    item.endAt ?? null,
    item.deleted === true,
  ])

const readItem = async (db: Executor, ownerId: string, id: string): Promise<ItemRow | undefined> => {
  const row: ItemRow | undefined = await db.get(`SELECT ${COLUMNS} FROM training_items WHERE owner_id = ? AND id = ?`, ownerId, id)
  return row && readFields(ownerId, "training_items", id, row)
}

const readMeta = async (db: Executor, ownerId: string, id: string): Promise<MetaRow | undefined> => {
  const row: MetaRow | undefined = await db.get("SELECT version, operation_id, base, resolve, conflict FROM training_meta WHERE owner_id = ? AND id = ?", ownerId, id)
  return row && readFields(ownerId, "training_meta", id, row)
}

const writeItem = async (tx: Executor, ownerId: string, item: TrainingItem): Promise<{ changes: number }> =>
  tx.run(
    `INSERT INTO training_items (owner_id, ${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ownerId,
    item.id,
    item.kind,
    item.at,
    item.updatedAt,
    item.technique ?? null,
    item.dreamId ?? null,
    item.sessionId ?? null,
    item.outcome === undefined ? null : await seal(ownerId, "training_items", item.id, "outcome", item.outcome),
    item.note === undefined ? null : await seal(ownerId, "training_items", item.id, "note", item.note),
    item.values === undefined ? null : await seal(ownerId, "training_items", item.id, "values_json", JSON.stringify(item.values)),
    item.frequency ?? null,
    item.enabled === undefined ? null : item.enabled ? 1 : 0,
    item.endAt ?? null,
    item.deleted === true ? 1 : 0,
  )

const writeMeta = async (tx: Executor, ownerId: string, id: string, meta: MetaRow): Promise<{ changes: number }> =>
  tx.run(
    "INSERT INTO training_meta (owner_id, id, version, operation_id, base, resolve, conflict) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ownerId,
    id,
    meta.version,
    meta.operation_id,
    meta.base,
    meta.resolve,
    meta.conflict === null ? null : await seal(ownerId, "training_meta", id, "conflict", meta.conflict),
  )

/**
 * Stores the item as this phone's latest and queues it for the server. An
 * edit already waiting for the same item is replaced: under a new operation
 * id, because the content changed, and on the base that edit was built on.
 */
async function put(tx: Executor, ownerId: string, item: TrainingItem, resolve: boolean): Promise<void> {
  const meta = await readMeta(tx, ownerId, item.id)
  const version = meta?.version ?? 0
  const base = meta !== undefined && meta.operation_id !== null ? (meta.base ?? version) : version
  await tx.run("DELETE FROM training_items WHERE owner_id = ? AND id = ?", ownerId, item.id)
  await writeItem(tx, ownerId, item)
  await tx.run("DELETE FROM training_meta WHERE owner_id = ? AND id = ?", ownerId, item.id)
  await writeMeta(tx, ownerId, item.id, { version, operation_id: crypto.randomUUID(), base, resolve: resolve ? 1 : 0, conflict: null })
}

/** Makes the server's record this phone's truth: its item, its version, and nothing waiting. */
async function settle(tx: Executor, ownerId: string, record: TrainingRecord): Promise<void> {
  const { item } = record
  await tx.run("DELETE FROM training_items WHERE owner_id = ? AND id = ?", ownerId, item.id)
  // A clear that reached the server leaves no item behind. Its version stays,
  // so an older snapshot cannot bring the item back.
  // A concurrent proposal still needs a visible choice even when the
  // accepted side is an empty tombstone.
  if (!item.deleted || record.conflict) await writeItem(tx, ownerId, item)
  await tx.run("DELETE FROM training_meta WHERE owner_id = ? AND id = ?", ownerId, item.id)
  await writeMeta(tx, ownerId, item.id, {
    version: record.version,
    operation_id: null,
    base: null,
    resolve: 0,
    conflict: record.conflict === undefined ? null : JSON.stringify(record.conflict),
  })
}

/** Replace acknowledged history with the restored collection. Preserve
 * offline work, but never let a reused revision number imply agreement. */
export async function rebaselineTraining(tx: Tx, ownerId: string, records: ReadonlyArray<TrainingRecord>) {
  const local = await tx.all("SELECT id, operation_id, base FROM training_meta WHERE owner_id = ?", ownerId)
  const pending = new Set<string>()
  for (const row of local) {
    if (row.operation_id !== null) {
      pending.add(row.id)
      if (row.base > 0) await tx.run(
        "UPDATE training_meta SET operation_id = ?, base = 0, version = 0, resolve = 0, conflict = NULL WHERE owner_id = ? AND id = ?",
        crypto.randomUUID(), ownerId, row.id)
    } else {
      await tx.run("DELETE FROM training_meta WHERE owner_id = ? AND id = ?", ownerId, row.id)
      await tx.run("DELETE FROM training_items WHERE owner_id = ? AND id = ?", ownerId, row.id)
    }
  }
  for (const record of records) if (!pending.has(record.item.id)) await settle(tx, ownerId, record)
}

/** The collection as this phone holds it, and what still has to be sent. A clear is not part of the collection; it only travels. */
export async function state(
  db: Executor,
  ownerId: string,
): Promise<{ records: ReadonlyArray<TrainingRecord>; pending: ReadonlyArray<TrainingEdit> }> {
  const rows: Array<ItemRow & MetaRow> = await db.all(
    `SELECT i.${COLUMNS}, m.version, m.operation_id, m.base, m.resolve, m.conflict
     FROM training_items i LEFT JOIN training_meta m ON m.owner_id = i.owner_id AND m.id = i.id
     WHERE i.owner_id = ? ORDER BY i.at, i.id`,
    ownerId,
  )
  const records: Array<TrainingRecord> = []
  const pending: Array<TrainingEdit> = []
  const visible = await Promise.all(rows.map(row => readFields(ownerId, "training_items", row.id, row)))
  for (const row of visible) {
    const item = toItem(row)
    if (row.operation_id !== null && row.operation_id !== undefined) {
      pending.push({ item, base: row.base ?? 0, operationId: row.operation_id, resolve: row.resolve === 1 })
    }
    if (row.deleted === 1 && !row.conflict) continue
    records.push({
      item,
      version: row.version ?? 0,
      ...(row.conflict == null ? {} : { conflict: JSON.parse(
        await unseal(ownerId, "training_meta", row.id, "conflict", row.conflict)) as TrainingItem }),
    })
  }
  return { records, pending }
}

/** Saves every item here in one commit and queues each of it. Nothing is kept if one of them fails. */
export async function write(db: Database, epoch: number, ownerId: string, items: ReadonlyArray<TrainingItem>, resolve: boolean): Promise<void> {
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      for (const item of items) await put(tx, ownerId, item, resolve)
    })
    .immediate()
}

/**
 * Applies the server's answer to one sent edit (`operationId` given) or a
 * full snapshot. Answers whether anything the page shows is different now.
 * An item with an edit still waiting keeps its local content and that edit's base.
 */
export async function receive(
  db: Database,
  epoch: number,
  ownerId: string,
  records: ReadonlyArray<TrainingRecord>,
  operationId: string | undefined,
): Promise<boolean> {
  let changed = false
  await db
    .transactionAsync(async (tx: Tx) => {
      await assertOwner(tx, epoch)
      for (const record of records) {
        const { item } = record
        const row = await readItem(tx, ownerId, item.id)
        const meta = await readMeta(tx, ownerId, item.id)
        const version = meta?.version ?? 0
        const waiting = meta !== undefined && meta.operation_id !== null

        if (operationId !== undefined) {
          if (waiting && meta.operation_id === operationId) {
            // The edit this answers is finished.
            await settle(tx, ownerId, record)
            changed = true
          } else if (waiting && !record.conflict) {
            // A newer change was made while this edit was in flight. It stays,
            // built now on the version the server has just committed.
            await tx.run("UPDATE training_meta SET version = ?, base = ? WHERE owner_id = ? AND id = ?", record.version, record.version, ownerId, item.id)
          } else if (record.version > version) {
            // A late answer for an edit that is already finished, or its repeat.
            await settle(tx, ownerId, record)
            changed = true
          }
          continue
        }

        // Snapshot. An item that still has to be sent is newer than anything the server holds.
        if (waiting) {
          if (version !== record.version) {
            await tx.run("UPDATE training_meta SET version = ? WHERE owner_id = ? AND id = ?", record.version, ownerId, item.id)
          }
          continue
        }
        // Older than what this phone already applied.
        if (record.version < version) continue
        // A clear for an item this phone holds nothing of changes nothing here.
        if (row === undefined && item.deleted && !record.conflict && version === record.version) continue
        // A cleared item stays cleared. Only a newer server version can bring it back.
        if (record.version === version && row?.deleted === 1 && item.deleted !== true) continue
        if (record.version === version && row === undefined && meta !== undefined && !record.conflict) continue
        const storedConflict = meta === undefined || meta.conflict === null ? undefined : canonical(JSON.parse(meta.conflict) as TrainingItem)
        if (record.version === version && row !== undefined && canonical(toItem(row)) === canonical(item) &&
          storedConflict === (record.conflict === undefined ? undefined : canonical(record.conflict))) continue
        await settle(tx, ownerId, record)
        changed = true
      }
    })
    .immediate()
  return changed
}

// An entry deleted for good takes its answers with it. Practice that only
// referred to it keeps its own life and loses the link. Both travel as edits,
// and a stale snapshot cannot restore what was removed.
onDreamPurged(async (tx, ownerId, dreamId) => {
  const rows: Array<ItemRow> = await tx.all(
    `SELECT ${COLUMNS} FROM training_items WHERE owner_id = ? AND dream_id = ? AND deleted = 0`,
    ownerId,
    dreamId,
  )
  for (const row of rows) {
    const item = toItem(await readFields(ownerId, "training_items", row.id, row))
    await put(tx, ownerId, unlinkDream(item), false)
  }
})
