import type { Executor } from "./store.ts"
import { JournalError } from "./errors.ts"
import { generateVoiceKey, openChunk, openVoiceKeys, sealChunk, type VoiceKeys } from "./voiceKeys.ts"

// Only the single writer worker imports this module. The key store is separate
// from recording keys, so removal of a recording cannot affect a journal.
const columns = {
  dreams: ["id", "text", "tags"],
  operations: ["operation_id", "input", "text", "tags"],
  recordings: ["id", "tags", "notes", "transcript", "tone"],
  voice_receipts: ["operation_id", "input"],
  dream_voice: ["dream_id", "transcript", "tone"],
  replica_conflicts: ["id", "record"],
  training_items: ["id", "note", "outcome", "values_json"],
  training_meta: ["id", "conflict"]
} as const
type Table = keyof typeof columns
const codec = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true })
const active = new Map<string, CryptoKey>()
export const isUnlocked = (owner: string) => active.has(owner)
let vault: VoiceKeys | undefined
const keys = async () => vault ??= await openVoiceKeys("somna-journal-keys")
const keyFor = (owner: string) => {
  const key = active.get(owner)
  if (!key) throw new JournalError("unavailable")
  return key
}

const encode = (data: Uint8Array) => {
  let binary = ""
  for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192))
  return "s1." + btoa(binary)
}

const encrypt = async (key: CryptoKey, owner: string, context: string, value: string) =>
  encode(await sealChunk(key, owner, context, 0, codec.encode(value)))

const decrypt = async (key: CryptoKey, owner: string, context: string, value: string) => {
  if (!value.startsWith("s1.")) throw new JournalError("storage")
  const data = Uint8Array.from(atob(value.slice(3)), c => c.charCodeAt(0))
  return decoder.decode(await openChunk(key, owner, context, 0, data))
}

// A verifier inside Turso distinguishes a fresh journal from one whose key
// was evicted. Never generate a replacement over unreadable entries.
export async function unlockContent(db: Executor, owner: string) {
  if (active.has(owner)) return
  const store = await keys()
  const row = await db.get("SELECT proof FROM journal_keys WHERE owner_id = ?", owner)
  let key = await store.get(owner)
  if (!row) {
    if (!key) {
      await store.put(owner, await generateVoiceKey())
      key = await store.get(owner)
    }
    if (!key) throw new JournalError("unavailable")
    const proof = await encrypt(key, owner, "proof", "somna")
    await db.run("INSERT INTO journal_keys(owner_id, proof) VALUES (?, ?)", owner, proof)
  } else if (!key || await decrypt(key, owner, "proof", row.proof).catch(() => null) !== "somna") {
    throw new JournalError("key_missing")
  }
  active.set(owner, key)
}

export async function forgetContent(owner: string) {
  active.delete(owner)
  const store = await keys()
  await store.remove(owner)
  if (await store.get(owner)) throw new JournalError("cleanup_pending")
}

// Empty strings remain empty so deadline sweeps can clear suggestions without
// a decryption pass. Nonempty fields are bound to owner, table, row and column.
// The table is a plain name here, so a store beside these columns can bind its
// own rows without taking part in the legacy rewrite above.
export const seal = async (owner: string, table: string, id: string, field: string, value: string) =>
  value === "" ? "" : encrypt(keyFor(owner), owner, JSON.stringify([table, id, field]), value)

export const unseal = async (owner: string, table: string, id: string, field: string, value: string) =>
  value === "" ? "" : decrypt(keyFor(owner), owner, JSON.stringify([table, id, field]), value)

export async function readFields<R extends object>(owner: string, table: Table, id: string, row: R): Promise<R> {
  const opened = { ...row }
  await Promise.all(columns[table].slice(1).map(async field => {
    const value = Reflect.get(row, field)
    if (typeof value === "string") Reflect.set(opened, field, await unseal(owner, table, id, field, value))
  }))
  return opened
}

// Version 6 rewrites the current logical fields in one migration transaction.
// A rollback can leave a newly provisioned key, reused on retry. Historical
// storage pages, filesystem snapshots and pre-upgrade copies can still exist.
export async function protectLegacyRows(tx: Executor) {
  for (const table of Object.keys(columns) as Table[]) {
    const [pk, ...fields] = columns[table]
    for (let offset = 0; ; offset += 64) {
      const rows = await tx.all(`SELECT owner_id, ${pk}, ${fields.join(", ")} FROM ${table}
        ORDER BY owner_id, ${pk} LIMIT 64 OFFSET ?`, offset)
      for (const row of rows) {
        const owner: string = row.owner_id
        const id: string = row[pk]
        await unlockContent(tx, owner)
        const values = await Promise.all(fields.map(field =>
          row[field] === null ? null : seal(owner, table, id, field, row[field])))
        const update = `UPDATE ${table} SET ${fields.map(f => f + " = ?").join(", ")} WHERE owner_id = ? AND ${pk} = ?`
        await tx.run(update, ...values, owner, id)
      }
      if (rows.length < 64) break
    }
  }
  await tx.run("INSERT INTO meta(key, value) VALUES ('content_checkpoint', 'pending')")
}

// Checkpoint outside the migration transaction. Only retire the marker after
// Turso reports a successful truncate. A busy writer is retried on next open.
export async function checkpointContent(db: Executor) {
  const pending = await db.get("SELECT value FROM meta WHERE key = 'content_checkpoint'")
  if (!pending) return
  const result = await db.get("PRAGMA wal_checkpoint(TRUNCATE)")
  if (result?.busy === 0 && result.log === 0) await db.run("DELETE FROM meta WHERE key = 'content_checkpoint'")
}
