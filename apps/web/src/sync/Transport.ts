import { privateSignal } from "../account/Privacy.ts"
import { Schema } from "effect"
import { TrainingBatch, TrainingRecord, type TrainingEdit } from "../../../../packages/domain/src/training.ts"
import { voice } from "../../../../packages/database/browser/voice.ts"
import {
  ChangePage, syncFormats, type DownloadStep, Manifest, MAX_VOICE_BYTES, PART_BYTES, OperationReceipt, SyncRecord, type SyncOperation
} from "../../../../packages/domain/src/sync.ts"
import { bindingKey, lockKey, parseBinding } from "../account/Binding.ts"
import { BackupStatus, PolicyPreview, PolicyState, type Policy } from "../../../../packages/domain/src/retention.ts"

import { WipeReport, type CheckWipes } from "../../../../packages/domain/src/wipes.ts"

export class SyncFailure extends Error {
  constructor(readonly status: number) { super("Sync request failed") }
}

export function checkBinding(ownerId: string, signal: AbortSignal) {
  signal.throwIfAborted()
  if (localStorage.getItem(lockKey) !== null || parseBinding(localStorage.getItem(bindingKey)) !== ownerId) {
    throw new SyncFailure(401)
  }
}

async function digest(data: Uint8Array<ArrayBuffer>) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data))
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

const Received = Schema.Struct({ received: Schema.Int })
const key = (id: string) => "id=" + encodeURIComponent(id)

/** One bound owner, with no background credential or upload outside this scope. */
export function transport(ownerId: string, scope: AbortSignal) {
  const signal = AbortSignal.any([scope, privateSignal()])
  const guard = () => checkBinding(ownerId, signal)
  const epochKey = "somna.sync.epoch:" + ownerId
  let epoch = localStorage.getItem(epochKey) ?? "initial"
  async function send(path: string, init?: RequestInit) {
    guard()
    const headers = new Headers(init?.headers)
    headers.set("X-Somna-Owner", ownerId)
    // Only the read barrier can look ahead to a replacement epoch.
    if (!path.startsWith("changes?") || !headers.has("X-Somna-Epoch")) headers.set("X-Somna-Epoch", epoch)
    const result = await fetch("/api/sync/" + path, {
      ...init, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      redirect: "error", mode: "same-origin", credentials: "same-origin", cache: "no-store"
    })
    guard()
    if (!result.ok) throw new SyncFailure(result.status)
    return result
  }
  async function read<S extends Schema.ConstraintDecoder<unknown>>(schema: S, path: string, init?: RequestInit): Promise<S["Type"]> {
    const json: unknown = await (await send(path, init)).json()
    guard()
    return Schema.decodeUnknownSync(schema)(json)
  }
  // Build one atomic batch. A crash, expired continuation or epoch change
  // discards this memory only. Neither the worker cursor nor write authority
  // moves until a complete batch has been installed.
  async function changes(after: number): Promise<ChangePage> {
    let cursor = after
    let readingEpoch = epoch
    let replacing = false
    let resume: ChangePage["window"]
    let catchUp = false
    const records = new Map<string, SyncRecord>()
    for (;;) {
      const headers = new Headers({ "X-Somna-Epoch": readingEpoch })
      if (resume) headers.set("X-Somna-Window", JSON.stringify(resume))
      if (replacing) headers.set("X-Somna-Baseline", "1")
      const page = await read(ChangePage, "changes?after=" + cursor, { headers })
      if (!page.epoch || !page.window || page.formats?.api !== syncFormats.api ||
          page.formats.operations !== syncFormats.operations) throw new SyncFailure(409)
      if (page.epoch !== readingEpoch || page.cursor < cursor) {
        if (replacing) throw new SyncFailure(409)
        readingEpoch = page.epoch
        cursor = 0
        replacing = true
        resume = undefined
        records.clear()
        continue
      }
      if (resume && (page.window.upper !== resume.upper || page.window.expiresAt !== resume.expiresAt) ||
          page.cursor > page.window.upper || !page.more && page.cursor !== page.window.upper ||
          page.more && page.cursor <= cursor) throw new SyncFailure(409)
      for (const record of page.records) records.set(record.id, record)
      cursor = page.cursor
      resume = page.more ? page.window : undefined
      if (page.more) {
        catchUp = true
        continue
      }
      // Never depend on a WebSocket notification for changes beyond the cut.
      if ((replacing || catchUp) && page.records.length) continue
      if (replacing !== (page.baseline !== undefined)) throw new SyncFailure(409)
      return { ...page, records: [...records.values()] }
    }
  }

  async function upload(id: string) {
    const item = await voice.get(ownerId, id)
    if (!item || item.state !== "kept" || !item.bytes || item.bytes > MAX_VOICE_BYTES) throw new SyncFailure(409)
    const blob = await voice.audio(ownerId, id)
    if (blob.size !== item.bytes) throw new SyncFailure(409)
    const sha256 = await digest(new Uint8Array(await blob.arrayBuffer()))
    const manifest = await read(Manifest, "audio?" + key(id), { method: "POST", headers: { "X-Somna-Digest": sha256 } })
    if (manifest.bytes !== blob.size || manifest.sha256 !== sha256) throw new SyncFailure(409)
    const parts = key(id) + "&transfer=" + manifest.transfer
    for (const seq of manifest.missing) {
      guard()
      if (seq * PART_BYTES >= blob.size) throw new SyncFailure(409)
      const part = blob.slice(seq * PART_BYTES, (seq + 1) * PART_BYTES)
      const ack = await read(Received, "part?" + parts + "&seq=" + seq, { method: "PUT", body: part })
      if (ack.received !== seq) throw new SyncFailure(409)
    }
    const result = await read(SyncRecord, "complete?" + parts, { method: "POST" })
    if (!result.ready || result.id !== id || result.wiped) throw new SyncFailure(409)
  }
  // The server verifies the whole upload before making an immutable transfer
  // readable. Check each authenticated part before checkpointing it. Only a
  // listen request collects the parts in memory, and never invokes the store.
  async function receiveAudio(id: string, bytes: number, save?: (step: DownloadStep) => Promise<number>) {
    const path = "audio?" + key(id)
    const manifest = await read(Manifest, path)
    if (manifest.missing.length || manifest.bytes !== bytes || bytes <= 0 || bytes > MAX_VOICE_BYTES) throw new SyncFailure(409)
    const { transfer } = manifest
    const start = save ? await save({ kind: "start", transfer, bytes }) : 0
    if (save && start * PART_BYTES < bytes) {
      const storage = await navigator.storage?.estimate?.().catch(() => undefined)
      if (storage?.quota !== undefined && storage.usage !== undefined &&
          storage.quota - storage.usage < bytes - start * PART_BYTES) throw new SyncFailure(507)
    }
    const parts: Array<ArrayBuffer> = []
    const url = "part?" + key(id) + "&transfer=" + transfer
    for (let seq = start; seq * PART_BYTES < bytes; seq++) {
      const response = await send(url + "&seq=" + seq)
      const part = await response.arrayBuffer()
      const data = new Uint8Array(part)
      if (part.byteLength !== Math.min(PART_BYTES, bytes - seq * PART_BYTES) ||
          await digest(data) !== response.headers.get("X-Somna-Part-Digest")) throw new SyncFailure(409)
      guard()
      if (save) await save({ kind: "part", transfer, seq, data })
      else parts.push(part)
    }
    // A resumed transfer may already have every part. Always reauthorize and
    // verify the same completed take just before exposing it on this device.
    const current = await read(Manifest, path)
    if (current.transfer !== transfer || current.sha256 !== manifest.sha256 ||
        current.bytes !== bytes || current.missing.length) throw new SyncFailure(409)
    guard()
    if (save) await save({ kind: "publish", transfer })
    return parts
  }
  const post = (value: unknown) => ({
    method: "POST", body: JSON.stringify(value), headers: { "Content-Type": "application/json" }
  })
  return {
    upload, guard,
    download: (id: string, bytes: number, save: (step: DownloadStep) => Promise<number>) => receiveAudio(id, bytes, save),
    listen: async (id: string, bytes: number, mime: string) => new Blob(await receiveAudio(id, bytes), { type: mime }),
    epoch: () => epoch,
    acknowledgeBaseline: (next: string) => {
      guard()
      localStorage.setItem(epochKey, next)
      epoch = next
    },
    wipes: (entries: typeof CheckWipes.Type) => read(Schema.Array(WipeReport), "wipes", post(entries)),
    settings: () => read(PolicyState, "privacy"),
    preview: (policy: Policy) => read(PolicyPreview, "preview", post(policy)),
    configure: (preview: PolicyPreview) => read(PolicyState, "configure", post({ ...preview, impacts: [] })),
    backup: (mode: "status" | "create" | "verify") =>
      read(BackupStatus, "backup", mode === "status" ? undefined : post({ mode })),
    changes,
    training: () => read(TrainingBatch, "training"),
    practice: (edit: TrainingEdit) => read(TrainingRecord, "training", post(edit)),
    history: (id: string) => read(Schema.Array(SyncRecord), "history?" + key(id)),
    apply: async (op: SyncOperation) => {
      // A restart cannot tell a first send from a lost reply. Resolve by ID
      // before posting mutable rows, including after local payload expiry.
      const receipt = await read(OperationReceipt, "receipt", post({ id: op.id, operationId: op.operationId }))
      if (receipt.state !== "missing") return receipt.record
      // The snapshot may have aged while another item was in flight. Let
      // the worker redact and re-read it instead of sending expired fields.
      const { dream, recording } = op.value
      const now = Date.now()
      if (dream?.voice && dream.voice.expiresAt <= now ||
          recording?.analysisUntil !== undefined && recording.analysisUntil <= now &&
          (recording.transcript || recording.tone || recording.toneApproved)) throw new SyncFailure(409)
      return read(SyncRecord, "operations", post(op))
    }
  }
}
