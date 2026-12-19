import { connect, type Transaction } from "@tursodatabase/database"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { PART_BYTES, MAX_VOICE_BYTES, type Manifest } from "../../../../packages/domain/src/sync.ts"
import { open, seal } from "./keys.ts"

type Row = {
  owner: string
  id: string
  transfer: string
  bytes: number
  envelope: Uint8Array
  started: number
  complete: number
}
const ttl = 86_400_000
const count = (row: Row) => Math.ceil(row.bytes / PART_BYTES)
const aad = (row: Row, index = -1) => JSON.stringify([row.owner, row.id, row.transfer, row.bytes, index])
const partSize = (row: Row, index: number) => index >= 0 && index < count(row)
  ? Math.min(PART_BYTES, row.bytes - index * PART_BYTES) : -1

export class TransferError extends Error {
  constructor(readonly status: number) { super("Recording unavailable") }
}

// The journal is authoritative. All methods run in the same serialized lane as
// the journal's active-record check. A transfer ID is bound to one immutable take.
export async function openAudio(path: string, master: Uint8Array) {
  const db = await connect(path)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS transfers (
      owner TEXT NOT NULL, id TEXT NOT NULL, transfer TEXT NOT NULL UNIQUE,
      bytes INTEGER NOT NULL, envelope BLOB NOT NULL, started INTEGER NOT NULL,
      complete INTEGER NOT NULL, PRIMARY KEY(owner,id)
    );
    CREATE TABLE IF NOT EXISTS pieces (
      transfer TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(transfer,seq)
    );
  `)
  const find = (owner: string, id: string): Promise<Row | undefined> =>
    db.get("SELECT * FROM transfers WHERE owner=? AND id=?", [owner, id])
  const drop = async (owner: string, id: string, expected?: string) => {
    const row = await find(owner, id)
    if (!row || (expected && expected !== row.transfer)) return
    await db.transactionAsync(async (tx: Transaction) => {
      await tx.run("DELETE FROM pieces WHERE transfer=?", [row.transfer])
      await tx.run("DELETE FROM transfers WHERE transfer=?", [row.transfer])
    }).immediate()
  }
  const unpack = (row: Row) => {
    const payload = open(master, aad(row), row.envelope)
    return { key: payload.subarray(0, 32), sha256: payload.subarray(32).toString("hex") }
  }
  async function current(owner: string, id: string, transfer?: string) {
    const row = await find(owner, id)
    if (!row || (transfer && row.transfer !== transfer)) throw new TransferError(409)
    if (!row.complete && row.started + ttl <= Date.now()) {
      await drop(owner, id, row.transfer)
      throw new TransferError(410)
    }
    return row
  }

  async function manifest(owner: string, id: string, bytes: number, digest?: string): Promise<Manifest> {
    let row = await find(owner, id)
    if (row && !row.complete && row.started + ttl <= Date.now()) {
      await drop(owner, id, row.transfer)
      row = undefined
    }
    if (!row) {
      if (!digest || bytes <= 0 || bytes > MAX_VOICE_BYTES) throw new TransferError(409)
      const quota = await db.get("SELECT count(*) AS n, sum(bytes) AS total FROM transfers WHERE owner=? AND complete=0", [owner])
      if (Number(quota.n) >= 16 || Number(quota.total) + bytes > 512 * 1024 * 1024) throw new TransferError(429)
      row = { owner, id, transfer: randomUUID(), bytes, envelope: new Uint8Array(), started: Date.now(), complete: 0 }
      row.envelope = seal(master, aad(row), Buffer.concat([randomBytes(32), Buffer.from(digest, "hex")]))
      await db.run("INSERT INTO transfers (owner,id,transfer,bytes,envelope,started,complete) VALUES (?,?,?,?,?,?,0)",
        [owner, id, row.transfer, bytes, row.envelope, row.started])
    }
    const { sha256 } = unpack(row)
    if (row.bytes !== bytes || (digest && sha256 !== digest) || (!digest && !row.complete)) throw new TransferError(409)
    const received = await db.all("SELECT seq FROM pieces WHERE transfer=?", [row.transfer])
    const present = new Set(received.map((part) => Number(part.seq)))
    const missing = Array.from({ length: count(row) }, (_, n) => n).filter((n) => !present.has(n))
    return { bytes, sha256, transfer: row.transfer, missing }
  }

  const readPart = async (row: Row, seq: number): Promise<Buffer | undefined> => {
    const result = await db.get("SELECT data FROM pieces WHERE transfer=? AND seq=?", [row.transfer, seq])
    if (!result) return
    const part = open(unpack(row).key, aad(row, seq), result.data)
    if (part.length !== partSize(row, seq)) throw new TransferError(409)
    return part
  }
  async function put(owner: string, id: string, transfer: string, seq: number, bytes: Uint8Array) {
    const row = await current(owner, id, transfer)
    if (partSize(row, seq) !== bytes.length) throw new TransferError(422)
    const prior = await readPart(row, seq)
    if (prior?.equals(bytes)) return
    if (prior || row.complete) throw new TransferError(409)
    const encrypted = seal(unpack(row).key, aad(row, seq), bytes)
    await db.run("INSERT INTO pieces (transfer,seq,data) VALUES (?,?,?)", [transfer, seq, encrypted])
  }
  async function complete(owner: string, id: string, transfer: string) {
    const row = await current(owner, id, transfer)
    if (row.complete) return
    const hash = createHash("sha256")
    for (let seq = 0; seq < count(row); seq++) {
      const part = await readPart(row, seq)
      if (!part) throw new TransferError(409)
      hash.update(part)
    }
    if (hash.digest("hex") !== unpack(row).sha256) {
      await drop(owner, id, row.transfer)
      throw new TransferError(422)
    }
    await db.run("UPDATE transfers SET complete=1 WHERE transfer=?", [row.transfer])
  }
  async function download(owner: string, id: string, transfer: string, seq: number) {
    const row = await current(owner, id, transfer)
    if (!row.complete) throw new TransferError(409)
    const data = await readPart(row, seq)
    if (!data) throw new TransferError(404)
    return data
  }
  async function sweep(visit: (owner: string, id: string, complete: boolean) => Promise<boolean>) {
    const rows = await db.all("SELECT owner,id,transfer,complete,started FROM transfers")
    for (const { owner, id, transfer, complete, started } of rows) {
      if ((!complete && started + ttl <= Date.now()) || !(await visit(owner, id, !!complete))) await drop(owner, id, transfer)
    }
  }
  async function forgetOwner(owner: string) {
    await db.transactionAsync(async (tx: Transaction) => {
      await tx.run("DELETE FROM pieces WHERE transfer IN (SELECT transfer FROM transfers WHERE owner=?)", [owner])
      await tx.run("DELETE FROM transfers WHERE owner=?", [owner])
    }).immediate()
  }
  const has = async (owner: string, id: string) => !!await find(owner, id)
  return { manifest, put, complete, download, drop, has, sweep, forgetOwner, close: () => db.close() }
}
