import type { connect, Transaction } from "@tursodatabase/database"
import { Schema } from "effect"
import { OwnerIdSchema } from "../../../../packages/domain/src/dream.ts"
import { Digest, MAX_VOICE_BYTES } from "../../../../packages/domain/src/sync.ts"
import { journalBytes } from "../sync/journalCrypto.ts"
import { boundaryFailure } from "./ledger.ts"

type Database = Awaited<ReturnType<typeof connect>>
const Cell = Schema.Union([Schema.Null, Schema.String, Schema.Int, Schema.Struct({ blob: Schema.String })])
type Cell = typeof Cell.Type
const Row = Schema.Record(Schema.String, Cell)
const Entry = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_VOICE_BYTES })),
  sha256: Digest
})
export type Entry = typeof Entry.Type
export const Snapshot = Schema.Struct({
  format: Schema.Literal(1), owner: OwnerIdSchema, savedAt: Schema.Int,
  tables: Schema.Record(Schema.String, Schema.Array(Row)), media: Schema.Array(Entry)
})
export type Snapshot = typeof Snapshot.Type

// Only account-owned journal tables are eligible. No auth, worker state, raw
// audio database, WAL, key material or provider credentials enter the archive.
async function inventory(db: Database) {
  const names = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'journal_%' ORDER BY name")
  const result = new Map<string, string[]>()
  for (const { name } of names) {
    if (!/^journal_[a-z_]+$/.test(name)) throw boundaryFailure()
    const fields = (await db.all("PRAGMA table_info(" + name + ")")).map(row => String(row.name))
    if (!fields.includes("owner") || fields.some(field => !/^[a-z_]+$/.test(field))) throw boundaryFailure()
    result.set(name, fields)
  }
  if (!result.has("journal_head") || !result.has("journal_version")) throw boundaryFailure()
  return result
}

export function snapshotStore(db: Database) {
  return {
    async capture(owner: string): Promise<Snapshot["tables"]> {
      const tables: Record<string, Array<Record<string, Cell>>> = {}
      for (const [name, fields] of await inventory(db)) {
        const rows = await db.all("SELECT * FROM " + name + " WHERE owner = ?", owner)
        tables[name] = rows.map(row => Object.fromEntries(fields.map(field => {
          const value = row[field]
          const bytes = journalBytes(value)
          return [field, bytes ? { blob: Buffer.from(bytes).toString("base64") } : value]
        })))
      }
      return tables
    },
    async importIntoEmpty(snapshot: Snapshot) {
      const schema = await inventory(db)
      // Checkpoints predating the Trainer contain neither training table.
      if (!snapshot.tables.journal_training && !snapshot.tables.journal_training_ops) {
        schema.delete("journal_training")
        schema.delete("journal_training_ops")
      }
      if (schema.size !== Object.keys(snapshot.tables).length) throw boundaryFailure()
      const playable = new Set(snapshot.media.map(m => m.id))
      await db.transactionAsync(async (tx: Transaction) => {
        for (const [name, fields] of schema) {
          const rows = snapshot.tables[name]
          if (!rows || await tx.get("SELECT 1 FROM " + name + " WHERE owner = ? LIMIT 1", snapshot.owner)) throw boundaryFailure()
          const insert = "INSERT INTO " + name + " (" + fields.join(",") + ") VALUES (" + fields.map(() => "?").join(",") + ")"
          for (const row of rows) {
            if (row.owner !== snapshot.owner || Object.keys(row).length !== fields.length) throw boundaryFailure()
            const values = fields.map(field => {
              if (!Object.hasOwn(row, field)) throw boundaryFailure()
              // A device holding the original may upload again after recovery.
              // History must never advertise an omitted BLOB as playable.
              if (field === "ready" && !playable.has(String(row.id))) return 0
              const value = row[field]
              return value && typeof value === "object" ? Buffer.from(value.blob, "base64") : value
            })
            await tx.run(insert, values)
          }
        }
      }).immediate()
    }
  }
}

export type SnapshotStore = ReturnType<typeof snapshotStore>
