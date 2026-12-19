import type { Server, ServerWebSocket, WebSocketHandler } from "bun"
import { Effect, Exit, Schema } from "effect"
import type { Kysely } from "kysely"
import type { DatabaseSchema } from "../../../../packages/database/server/index.ts"
import { join } from "node:path"
import { createHash } from "node:crypto"
import type { AuthService } from "../../../../packages/auth/src/index.ts"
import { CheckWipes } from "../../../../packages/domain/src/wipes.ts"
import { checkWipes } from "./wipes.ts"
import type { ApiConfigService } from "../config.ts"
import { cacheControl, isolationHeaders, jsonResponse } from "../http/headers.ts"
import type { VoiceApiService, VoiceGeneration } from "../voice.ts"
import { openAudio, TransferError } from "./audio.ts"
import { Digest, MAX_VOICE_BYTES, PART_BYTES, ReceiptRequest, SyncOperation, SyncWindow, syncFormats } from "../../../../packages/domain/src/sync.ts"
import { demuxerFor } from "../../../../packages/ai/src/index.ts"
import { PolicyChange, PolicyPreview } from "../../../../packages/domain/src/retention.ts"
import { journalWriter, type Priority } from "./writer.ts"
import type { Journal } from "./journal.ts"
import { backups } from "../recovery/backup.ts"
import { TrainingEdit } from "../../../../packages/domain/src/training.ts"

export type JournalPort = Journal
export type SocketSession = { owner: string; headers: Headers }
const isTransfer = Schema.is(Schema.String.check(Schema.isUUID(4)))
const isId = (id: string) => /^[\w-]{1,64}$/.test(id)
const integer = (raw: string | null) => {
  const value = Number(raw)
  if (raw === null || String(value) !== raw || !Number.isSafeInteger(value) || value < 0) throw new TransferError(400)
  return value
}
const denied = (status: number) => jsonResponse({ error: "sync_unavailable" }, status)

async function body(request: Request, limit: number) {
  const size = integer(request.headers.get("content-length"))
  if (size > limit) throw new TransferError(413)
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length !== size) throw new TransferError(400)
  return bytes
}

function operation(data: Uint8Array): SyncOperation {
  let op: SyncOperation
  try {
    op = Schema.decodeUnknownSync(SyncOperation)(JSON.parse(new TextDecoder().decode(data)))
  } catch { throw new TransferError(422) }
  const { dream, recording, wiped } = op.value
  if (!isId(op.id) || !isId(op.operationId) || (dream && recording) || (!dream && !recording && !wiped) ||
    (dream && (dream.id !== op.id || dream.voice?.localOnly || (dream.voice && dream.voice.tone.length > 240)))) throw new TransferError(422)
  if (recording && (wiped || recording.id !== op.id || recording.state !== "kept" || (recording.interrupted && !recording.playableMs) ||
    (recording.playableMs !== undefined && (!Number.isSafeInteger(recording.playableMs) || recording.playableMs <= 0)) ||
    !Number.isSafeInteger(recording.bytes) || recording.bytes <= 0 || recording.bytes > MAX_VOICE_BYTES ||
    !Number.isSafeInteger(recording.durationMs) || recording.durationMs < 0 || !demuxerFor(recording.mime) ||
    recording.tags.length > 24 || recording.tags.some((tag) => tag.length > 40 || !tag.trim()) ||
    recording.notes.length > 20_000 || recording.transcript.length > 20_000 || recording.tone.length > 240 ||
    (recording.toneApproved && !recording.tone.trim()) ||
    ((recording.transcript || recording.tone) && !recording.analysisUntil))) throw new TransferError(422)
  return op
}

async function payload<S extends Schema.ConstraintDecoder<unknown>>(request: Request, schema: S): Promise<S["Type"]> {
  const data = await body(request, 4096)
  try { return Schema.decodeUnknownSync(schema)(JSON.parse(new TextDecoder().decode(data))) }
  catch { throw new TransferError(422) }
}

/** All metadata, including history, uses the account read from Better Auth.
 * The WebSocket is only a wake-up hint. Every pull and every part is reauthorized. */
export function syncApi(config: ApiConfigService, auth: AuthService, db: Kysely<DatabaseSchema>, journal: JournalPort,
  keys: { audio: Uint8Array; recovery: Uint8Array }, storePath: string, epoch: string, adopted: boolean, halt: VoiceApiService["halt"]) {
  const archive = backups(config.dataDirectory, keys.recovery, process.env.SOMNA_WITNESS_DIR ? db : undefined)
  const sockets = new Set<ServerWebSocket<SocketSession>>()
  const websocket: WebSocketHandler<SocketSession> = {
    open: (socket) => { sockets.add(socket) },
    close: (socket) => { sockets.delete(socket) },
    message: (socket) => { socket.close(1008) },
    maxPayloadLength: 256,
    idleTimeout: 120
  }
  async function identity(headers: Headers) {
    const exit = await Effect.runPromiseExit(auth.session(headers))
    if (Exit.isSuccess(exit) && exit.value) return exit.value.user.id
    return null
  }
  function notify(owner: string) {
    for (const socket of sockets) {
      if (socket.data.owner !== owner || socket.readyState !== 1) continue
      void identity(socket.data.headers).then((id) => {
        if (id !== owner) socket.close(1008)
        else if (socket.readyState === 1) socket.send("changed")
      }).catch(() => socket.close())
    }
  }

  // Single writer per embedded database. Never hold the write lane while
  // receiving a body, waiting on a device or authenticating a socket.
  const writer = journalWriter()
  const serialize = writer.run
  let store: Awaited<ReturnType<typeof openAudio>> | undefined
  const audio = async () => store ??= await openAudio(join(storePath, "audio.db"), keys.audio)
  // One pending generation per owner. A failed checkpoint stays pending
  // until the next sweep or edit, without delaying any user request.
  const pending = new Map<string, symbol>()
  const due = new Set<string>()
  let scheduled = false
  let stopping = false
  function scheduleBackup() {
    if (stopping || scheduled || !due.size) return
    scheduled = true
    void serialize(async () => {
      const owner = due.values().next().value
      if (owner !== undefined) await checkpoint(owner)
    }, "maintenance").catch(() => undefined).finally(() => {
      scheduled = false
      scheduleBackup()
    })
  }
  function changed(owner: string) {
    pending.set(owner, Symbol())
    due.add(owner)
    scheduleBackup()
  }
  async function finishClosure(owner: string) {
    pending.delete(owner)
    due.delete(owner)
    archive.retire(owner)
    await (await audio()).forgetOwner(owner)
    await journal.forgetOwner(owner)
    await db.updateTable("somna_closure").set({ complete: 1 }).where("owner", "=", owner).execute()
  }
  // Share the writer with sync, media publication, expiry and recovery.
  // Revoke the archive before committing identity deletion. A committed
  // closure remains queued across restarts until both stores are cleared.
  function closeAccount(owner: string, commit: (beforeCommit: () => void) => Promise<void>, signal?: AbortSignal) {
    return serialize(async () => {
      await commit(() => {
        archive.block(owner, "closing")
        changed(owner)
      })
      notify(owner)
      try { await finishClosure(owner) }
      catch { return false }
      return true
    }, "urgent", signal)
  }
  async function revalidate() {
    for (const socket of sockets) {
      if (socket.readyState === 1 && await identity(socket.data.headers) !== socket.data.owner) socket.close(1008)
    }
  }
  async function checkpoint(owner: string, signal?: AbortSignal) {
    const generation = pending.get(owner) ?? Symbol()
    pending.set(owner, generation)
    due.delete(owner)
    const result = await archive.create(owner, journal, await audio(), async () => {
      await writer.pause()
      signal?.throwIfAborted()
      // A newer save, policy, wipe or closure owns the next checkpoint.
      if (pending.get(owner) !== generation) throw new TransferError(409)
    })
    pending.delete(owner)
    return result
  }
  async function expire(owner?: string) {
    const expired = await journal.sweep(owner)
    for (const account of new Set(expired.map(row => row.owner))) {
      changed(account)
      archive.block(account, "expiry")
      for (const row of expired) {
        if (row.owner !== account) continue
        const head = await journal.get(row.owner, row.id)
        if (head?.life?.audioExpired || head?.wiped || head?.life?.purged) {
          await halt(row.owner, row.id)
          await (await audio()).drop(row.owner, row.id)
        }
      }
      notify(account)
    }
  }
  let checkExisting = true
  async function reconcile() {
    const waiting = await db.selectFrom("somna_closure").select("owner").where("complete", "=", 0).execute()
    for (const { owner } of waiting) await finishClosure(owner)
    await expire()
    await (await audio()).sweep(async (owner, id, complete) => {
      const row = await journal.get(owner, id)
      if (!row?.recording || row.wiped || row.life?.audioExpired || row.life?.purged) return false
      if (complete && !row.ready) {
        archive.block(owner, "entry")
        changed(owner)
        await journal.publish(owner, id)
        notify(owner)
      }
      return true
    })
    if (checkExisting) {
      // Include journals made before backups were introduced and resume work
      // interrupted after revocation. Never replace inconsistent evidence.
      for (const owner of await journal.owners()) {
        const { state } = archive.status(owner)
        if (state === "pending" || state === "none" || (adopted && state === "ready")) changed(owner)
      }
      checkExisting = false
    }
    for (const owner of pending.keys()) due.add(owner)
    scheduleBackup()
  }
  let sweeping = false
  const sweep = () => {
    if (sweeping || stopping) return
    sweeping = true
    void serialize(reconcile, "maintenance").catch(() => undefined).finally(() => { sweeping = false })
  }
  sweep()
  const clock = setInterval(sweep, 60_000)

  async function handle(request: Request, server: Server<SocketSession>, signal = request.signal): Promise<Response | undefined> {
    try {
      const url = new URL(request.url)
      const route = url.pathname.slice("/api/sync/".length)
      const origin = request.headers.get("origin")
      const site = request.headers.get("sec-fetch-site")
      const { method } = request
      if ((origin !== null || method !== "GET" || route === "events") && origin !== config.origin) return denied(403)
      if (site && site !== "same-origin" && site !== "none") return denied(403)
      const owner = await identity(request.headers)
      signal.throwIfAborted()
      if (!owner) return denied(401)
      if (route === "events" && method === "GET") {
        const headers = new Headers({ cookie: request.headers.get("cookie") ?? "" })
        return server.upgrade(request, { data: { owner, headers } }) ? undefined : denied(400)
      }
      if (request.headers.get("X-Somna-Owner") !== owner) return denied(403)
      // Body upload and waiting for the writer may span a session revocation.
      const authorized = <A>(work: () => Promise<A>, priority: Priority = "normal") => serialize(async () => {
        if (await identity(request.headers) !== owner) throw new TransferError(401)
        signal.throwIfAborted()
        const answer = await work()
        if (await identity(request.headers) !== owner) throw new TransferError(401)
        return answer
      }, priority, signal)
      const stale = (request.headers.get("X-Somna-Epoch") ?? "initial") !== epoch
      if (stale && method !== "GET") return denied(409)
      if (route === "changes" && method === "GET") {
        const after = integer(url.searchParams.get("after"))
        const continuation = request.headers.get("X-Somna-Window")
        const resume = continuation === null ? undefined : Schema.decodeUnknownOption(SyncWindow)(JSON.parse(continuation))
        if (resume && (stale || resume._tag === "None")) return denied(409)
        return await authorized(async () => {
          await expire(owner)
          const page = { ...await journal.changes(owner, stale ? 0 : after, epoch, resume?.value), formats: syncFormats }
          // The final catch-up read is a barrier. Capture training in this
          // same writer turn so links and journal records agree on restore.
          if (!page.more && !page.records.length && request.headers.get("X-Somna-Baseline") === "1") {
            return jsonResponse({ ...page, baseline: await journal.training(owner) }, 200)
          }
          return jsonResponse(page, 200)
        })
      }
      if (route === "wipes" && method === "POST") {
        const checks = await payload(request, CheckWipes)
        return await authorized(async () => {
          const session = await Effect.runPromise(auth.session(request.headers))
          if (session?.user.id !== owner) return denied(401)
          return jsonResponse(await checkWipes(db, journal, audio, archive, owner, session.sessionId, checks), 200)
        }, "urgent")
      }
      if (route === "privacy" && method === "GET") {
        return jsonResponse(await authorized(() => journal.settings(owner)), 200)
      }
      if (route === "preview" && method === "POST") {
        const policy = await payload(request, PolicyChange)
        return await authorized(async () => {
          await expire(owner)
          return jsonResponse(await journal.preview(owner, policy), 200)
        })
      }
      if (route === "configure" && method === "POST") {
        const preview = await payload(request, PolicyPreview)
        return await authorized(async () => {
          await expire(owner)
          const current = await journal.preview(owner, preview.policy)
          if (current.token !== preview.token || current.revision !== preview.revision ||
            current.audioDue !== preview.audioDue || current.aiDue !== preview.aiDue) return denied(409)
          archive.block(owner, "retention")
          changed(owner)
          const state = await journal.configure(owner, current)
          await (await audio()).sweep(async (userId, id) => {
            if (userId !== owner) return true
            const row = await journal.get(owner, id)
            const keep = !!row?.recording && !row.life?.audioExpired && !row.wiped
            if (!keep) await halt(owner, id)
            return keep
          })
          notify(owner)
          return jsonResponse(state, 200)
        }, "urgent")
      }
      if (route === "backup" && (method === "GET" || method === "POST")) {
        const mode = method === "GET" ? "status" : (await payload(request,
          Schema.Struct({ mode: Schema.Literals(["create", "verify"]) }))).mode
        return await authorized(async () => {
          await expire(owner)
          const result = mode === "create" ? await checkpoint(owner, signal)
            : mode === "verify" ? await archive.verify(owner, async () => {
              await writer.pause()
              signal.throwIfAborted()
            }) : archive.status(owner)
          return jsonResponse(result, 200)
        }, mode === "status" ? "normal" : "archive")
      }
      if (route === "training" && (method === "GET" || method === "POST")) {
        const edit = method === "POST" ? Schema.decodeUnknownOption(TrainingEdit)(
          JSON.parse(new TextDecoder().decode(await body(request, 192 * 1024)))) : null
        if (edit?._tag === "None") return denied(422)
        return await authorized(async () => {
          if (!edit) return jsonResponse({ records: await journal.training(owner) }, 200)
          archive.block(owner, "entry")
          changed(owner)
          const record = await journal.practice(owner, edit.value)
          notify(owner)
          return jsonResponse(record, 200)
        })
      }
      if (route === "receipt" && method === "POST") {
        const { id, operationId } = await payload(request, ReceiptRequest)
        if (!isId(id) || !isId(operationId)) return denied(422)
        return await authorized(async () => {
          const outcome = await journal.receipt(owner, id, operationId)
          if (outcome.state !== "missing") {
            const row = outcome.record
            if (row.wiped || row.life?.audioExpired || row.life?.purged) await (await audio()).drop(owner, id)
          }
          return jsonResponse(outcome, 200)
        })
      }
      if (route === "operations" && method === "POST") {
        const op = operation(await body(request, 512 * 1024))
        return await authorized(async () => {
          await expire(owner)
          archive.block(owner, op.action?.kind ?? (op.value.wiped ? "wipe" : "entry"))
          changed(owner)
          const receipt = await journal.apply(owner, op)
          // A lost-response retry can name an older version. The immutable
          // receipt settles that intent, but only the latest state may be installed.
          const result = await journal.get(owner, op.id) ?? receipt
          notify(owner)
          // Commit the fence first. A crash or failed unlink leaves playback
          // forbidden. The periodic sweep and identical retry finish cleanup.
          const removed = result.wiped || result.life?.audioExpired || result.life?.purged
          if (removed || result.life?.trash) await halt(owner, op.id)
          if (removed) await (await audio()).drop(owner, op.id)
          return jsonResponse(result, 200)
        }, op.value.wiped || op.action?.kind === "trash" || op.action?.kind === "purge" ? "urgent" : "normal")
      }
      const id = url.searchParams.get("id") ?? ""
      if (!isId(id)) return denied(400)
      if (route === "history" && method === "GET") {
        return jsonResponse(await authorized(async () => {
          await expire(owner)
          return journal.history(owner, id)
        }), 200)
      }
      const data = route === "part" && method === "PUT" ? await body(request, PART_BYTES) : null
      return await authorized(async () => {
        const row = await journal.get(owner, id)
        if (stale) return denied(409)
        if (!row?.recording || row.wiped || row.life?.audioExpired || row.life?.purged ||
            (row.life?.audioExpiresAt ?? Infinity) <= Date.now()) return denied(410)
        const db = await audio()
        if (route === "audio" && (method === "GET" || method === "POST")) {
          const digest = method === "POST" ? request.headers.get("X-Somna-Digest") : undefined
          if (digest !== undefined && !Schema.is(Digest)(digest)) return denied(422)
          if (method === "GET" && !row.ready) return denied(409)
          return jsonResponse(await db.manifest(owner, id, row.recording.bytes, digest), 200)
        }
        const transfer = url.searchParams.get("transfer") ?? ""
        if (!isTransfer(transfer)) return denied(400)
        if (route === "complete" && method === "POST") {
          await db.complete(owner, id, transfer)
          if (row.ready) return jsonResponse(row, 200)
          archive.block(owner, "entry")
          changed(owner)
          const ready = await journal.publish(owner, id)
          notify(owner)
          return jsonResponse(ready, 200)
        }
        if (route !== "part") return denied(404)
        const seq = integer(url.searchParams.get("seq"))
        if (data) {
          await db.put(owner, id, transfer, seq, data)
          return jsonResponse({ received: seq }, 200)
        }
        if (method !== "GET" || !row.ready) return denied(409)
        const bytes = await db.download(owner, id, transfer, seq)
        return new Response(new Uint8Array(bytes), { headers: {
          ...isolationHeaders, "Cache-Control": cacheControl.private, "Content-Type": "application/octet-stream",
          "X-Somna-Part-Digest": createHash("sha256").update(bytes).digest("hex")
        } })
      })
    } catch (error) {
      return denied(error instanceof TransferError ? error.status : error instanceof Error && error.message === "conflict" ? 409 : 503)
    }
  }
  return {
    handle, websocket, closeAccount, revalidate,
    /** Saved analysis may use only the immutable, verified generation the person selected. */
    voiceSource: (owner: string, id: string, commit?: (generation: VoiceGeneration) => Promise<boolean>) => serialize(async () => {
      const row = await journal.get(owner, id)
      if (!row?.ready || !row.recording || row.wiped || row.life?.trash || row.life?.audioExpired || row.life?.purged ||
          (row.life?.audioExpiresAt !== undefined && row.life.audioExpiresAt <= Date.now())) return null
      const { transfer, sha256 } = await (await audio()).manifest(owner, id, row.recording.bytes)
      const generation = { transfer, sha256, until: row.recording.analysisUntil ?? Infinity }
      if (commit && !await commit(generation)) return null
      return generation
    }),
    async close() {
      stopping = true
      clearInterval(clock)
      for (const socket of sockets) socket.close(1001)
      await writer.close()
      await store?.close()
    }
  }
}
