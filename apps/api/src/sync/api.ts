import type { Server, ServerWebSocket, WebSocketHandler } from "bun"
import { Effect, Exit, Schema } from "effect"
import { join } from "node:path"
import { type AccountsService } from "../accounts.ts"
import type { ApiConfigService } from "../config.ts"
import { cacheControl, isolationHeaders, jsonResponse } from "../http/headers.ts"
import { openAudio, TransferError } from "./audio.ts"
import { Digest, MAX_VOICE_BYTES, PART_BYTES, SyncOperation,
  type ChangePage, type SyncRecord } from "../../../../packages/domain/src/sync.ts"
import { demuxerFor } from "../../../../packages/ai/src/index.ts"

export type JournalPort = {
  changes(owner: string, after: number): Promise<ChangePage>
  apply(owner: string, op: SyncOperation): Promise<SyncRecord>
  get(owner: string, id: string): Promise<SyncRecord | null>
  history(owner: string, id: string): Promise<readonly SyncRecord[]>
  publish(owner: string, id: string): Promise<SyncRecord>
}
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
    (dream && (dream.id !== op.id || (dream.voice && dream.voice.tone.length > 240)))) throw new TransferError(422)
  if (recording && (wiped || recording.id !== op.id || recording.state !== "kept" || recording.interrupted ||
    !Number.isSafeInteger(recording.bytes) || recording.bytes <= 0 || recording.bytes > MAX_VOICE_BYTES ||
    !Number.isSafeInteger(recording.durationMs) || recording.durationMs < 0 || !demuxerFor(recording.mime) ||
    recording.tags.length > 24 || recording.tags.some((tag) => tag.length > 40 || !tag.trim()) ||
    recording.notes.length > 20_000 || recording.transcript.length > 20_000 || recording.tone.length > 240 ||
    (recording.toneApproved && !recording.tone.trim()) ||
    ((recording.transcript || recording.tone) && !recording.analysisUntil))) throw new TransferError(422)
  return op
}

/** All metadata, including history, uses the account read from Better Auth.
 * The WebSocket is only a wake-up hint. Every pull and every part is reauthorized. */
export function syncApi(config: ApiConfigService, accounts: AccountsService, journal: JournalPort, audioKey: Uint8Array) {
  const sockets = new Set<ServerWebSocket<SocketSession>>()
  const websocket: WebSocketHandler<SocketSession> = {
    open: (socket) => { sockets.add(socket) },
    close: (socket) => { sockets.delete(socket) },
    message: (socket) => { socket.close(1008) },
    maxPayloadLength: 256,
    idleTimeout: 120
  }
  async function identity(headers: Headers) {
    const exit = await Effect.runPromiseExit(accounts.current(headers))
    if (Exit.isSuccess(exit)) return exit.value.user.id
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
  let tail = Promise.resolve()
  const serialize = <A>(work: () => Promise<A>): Promise<A> => {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  let store: Awaited<ReturnType<typeof openAudio>> | undefined
  const audio = async () => store ??= await openAudio(join(config.dataDirectory, "audio.db"), audioKey)
  async function reconcile() {
    await (await audio()).sweep(async (owner, id, complete) => {
      const row = await journal.get(owner, id)
      if (!row?.recording || row.wiped) return false
      if (complete && !row.ready) {
        await journal.publish(owner, id)
        notify(owner)
      }
      return true
    })
  }
  const sweep = () => { void serialize(reconcile).catch(() => undefined) }
  sweep()
  const clock = setInterval(sweep, 15 * 60_000)

  async function handle(request: Request, server: Server<SocketSession>): Promise<Response | undefined> {
    try {
      const url = new URL(request.url)
      const route = url.pathname.slice("/api/sync/".length)
      const origin = request.headers.get("origin")
      const site = request.headers.get("sec-fetch-site")
      const { method } = request
      if ((origin !== null || method !== "GET" || route === "events") && origin !== config.origin) return denied(403)
      if (site && site !== "same-origin" && site !== "none") return denied(403)
      const owner = await identity(request.headers)
      if (!owner) return denied(401)
      if (route === "events" && method === "GET") {
        const headers = new Headers({ cookie: request.headers.get("cookie") ?? "" })
        return server.upgrade(request, { data: { owner, headers } }) ? undefined : denied(400)
      }
      if (request.headers.get("X-Somna-Owner") !== owner) return denied(403)
      if (route === "changes" && method === "GET") {
        const after = integer(url.searchParams.get("after"))
        return jsonResponse(await serialize(() => journal.changes(owner, after)), 200)
      }
      if (route === "operations" && method === "POST") {
        const op = operation(await body(request, 512 * 1024))
        return await serialize(async () => {
          const receipt = await journal.apply(owner, op)
          // A lost-response retry can name an older version. The immutable
          // receipt settles that intent, but only the latest state may be installed.
          const result = await journal.get(owner, op.id) ?? receipt
          notify(owner)
          // Commit the fence first. A crash or failed unlink leaves playback
          // forbidden. The periodic sweep and identical retry finish cleanup.
          if (result.wiped) await (await audio()).drop(owner, op.id)
          return jsonResponse(result, 200)
        })
      }
      const id = url.searchParams.get("id") ?? ""
      if (!isId(id)) return denied(400)
      if (route === "history" && method === "GET") {
        return jsonResponse(await serialize(() => journal.history(owner, id)), 200)
      }
      const data = route === "part" && method === "PUT" ? await body(request, PART_BYTES) : null
      return await serialize(async () => {
        const row = await journal.get(owner, id)
        if (!row?.recording || row.wiped) return denied(410)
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
          const ready = row.ready ? row : await journal.publish(owner, id)
          if (!row.ready) notify(owner)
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
          ...isolationHeaders, "Cache-Control": cacheControl.private, "Content-Type": "application/octet-stream"
        } })
      })
    } catch (error) {
      return denied(error instanceof TransferError ? error.status : error instanceof Error && error.message === "conflict" ? 409 : 503)
    }
  }
  return {
    handle, websocket,
    async close() {
      clearInterval(clock)
      for (const socket of sockets) socket.close(1001)
      await tail
      await store?.close()
    }
  }
}
