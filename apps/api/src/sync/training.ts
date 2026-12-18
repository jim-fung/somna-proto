import { createHmac } from "node:crypto"
import { Schema } from "effect"
import type { Transaction } from "@tursodatabase/database"
import {
  TrainingRecord, invited, removedItem, unlinkDream, type TrainingEdit, type TrainingItem
} from "../../../../packages/domain/src/training.ts"
import { journalConflict, journalOpen, journalSeal } from "./journalCrypto.ts"

type Readable = Pick<Transaction, "get" | "all">
export const trainingTables = [
  "create table if not exists journal_training (owner text not null, id text not null, version integer not null, value blob not null, primary key(owner,id))",
  "create table if not exists journal_training_ops (owner text not null, operation text not null, fingerprint text not null, primary key(owner,operation))"
]

const quiet = (item: TrainingItem) => item.outcome === "skip" || item.outcome === "skipped"
/** An invitation records only that a session's one question was shown. It holds no answer. */
const invitation = (item: TrainingItem) => item.kind === "answer" && item.outcome === invited
const same = (a: TrainingItem, b: TrainingItem) => JSON.stringify(a) === JSON.stringify(b)

export function trainingStore(key: Uint8Array) {
  const opaque = (owner: string, value: string) => createHmac("sha256", key)
    .update("training\0" + owner + "\0" + value).digest("hex")
  const read = (owner: string, row: { id: string; version: number; value: unknown }) =>
    Schema.decodeUnknownSync(TrainingRecord)(journalOpen(key, ["training", owner, row.id, String(row.version)], row.value))
  const list = async (tx: Readable, owner: string) =>
    (await tx.all("select id,version,value from journal_training where owner=?", owner)).map(row => read(owner, row))
  async function save(tx: Transaction, owner: string, record: TrainingRecord) {
    const id = opaque(owner, record.item.id)
    const value = journalSeal(key, ["training", owner, id, String(record.version)], record)
    await tx.run("insert or replace into journal_training(owner,id,version,value) values (?,?,?,?)",
      owner, id, record.version, Buffer.from(value))
    return record
  }

  async function apply(tx: Transaction, owner: string, edit: TrainingEdit, linkedRemoved: boolean) {
    const id = opaque(owner, edit.item.id)
    const prior = await tx.get("select id,version,value from journal_training where owner=? and id=?", owner, id)
    const head = prior ? read(owner, prior) : null
    const receipt = await tx.get("select fingerprint from journal_training_ops where owner=? and operation=?", owner, edit.operationId)
    const fingerprint = opaque(owner, JSON.stringify(edit))
    if (receipt) {
      if (!head || receipt.fingerprint !== fingerprint) throw journalConflict()
      return head
    }
    if (edit.base > (head?.version ?? 0) || head && edit.item.kind !== head.item.kind) throw journalConflict()
    const item = edit.item.deleted ? removedItem(edit.item) : linkedRemoved ? unlinkDream(edit.item) : edit.item
    const version = (head?.version ?? 0) + 1
    let next: TrainingRecord = { item, version }
    if (head) {
      const current = head.item
      if (invitation(item) && !current.deleted) next = head
      else if (item.kind === "answer" && item.outcome === "offered" && !current.deleted) next = head
      else if (item.kind === "answer" && current.outcome === "offered" && !head.conflict) next = { item, version }
      // Any answer, also one kept under the invitation's id by an earlier version, takes the invitation's place.
      else if (invitation(current) && !invitation(item) && !head.conflict) next = { item, version }
      else if (item.kind === "answer" && quiet(item) && !quiet(current) && !current.deleted) next = head
      else if (edit.base === head.version && edit.resolve) next = { item, version }
      else if (same(item, current) || head.conflict && same(item, head.conflict)) next = head
      else if (edit.base !== head.version || head.conflict) {
        if (head.conflict) throw journalConflict()
        // A skip never displaces a real answer. Independent records use
        // different IDs, so concurrent edits here are about the same action.
        if (!(item.kind === "answer" && quiet(current) && !quiet(item))) {
          next = { version, item: current, conflict: item }
        }
      }
    }
    await tx.run("insert into journal_training_ops(owner,operation,fingerprint) values (?,?,?)", owner, edit.operationId, fingerprint)
    return head === next ? next : save(tx, owner, next)
  }

  async function forgetDream(tx: Transaction, owner: string, id: string) {
    for (const record of await list(tx, owner)) {
      if (record.item.dreamId !== id && record.conflict?.dreamId !== id) continue
      const item = record.item.dreamId === id ? unlinkDream(record.item) : record.item
      const conflict = record.conflict?.dreamId === id ? undefined : record.conflict
      await save(tx, owner, { item, version: record.version + 1, ...(conflict ? { conflict } : {}) })
    }
  }
  return { list, apply, forgetDream }
}
