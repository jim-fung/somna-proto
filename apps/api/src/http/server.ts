import { Context, Effect, Exit, Layer, Schema } from "effect"
import { join } from "node:path"
import { Database } from "../../../../packages/database/server/index.ts"
import { Auth } from "../../../../packages/auth/src/index.ts"
import { accountRoutes } from "../accountRoutes.ts"
import { ApiConfig } from "../config.ts"
import { syncApi, type SocketSession } from "../sync/api.ts"
import { openJournal } from "../sync/journal.ts"
import { storeLocation } from "../recovery/epoch.ts"
import { syncKeys } from "../sync/keys.ts"
import { isolationHeaders, jsonResponse } from "./headers.ts"
import { VoiceApi } from "../voice.ts"
import { pushTransport } from "../reminders/push.ts"
import { startDispatcher } from "../reminders/dispatcher.ts"
import { HttpRouter, requestDeadlineMs } from "./router.ts"

export class HttpListenError extends Schema.TaggedError<HttpListenError>()("HttpListenError", {
  port: Schema.Number,
  cause: Schema.Defect()
}) {}

const internalError = (): Response =>
  new Response("Internal server error", {
    status: 500,
    headers: { ...isolationHeaders, "Content-Type": "text/plain; charset=utf-8" }
  })

// A timed-out write may already have committed. Stop queued work and
// bound the HTTP wait, but let a transaction finish under its original lock.
export async function withinDeadline(request: Request, run: (signal: AbortSignal) => Promise<Response | undefined>) {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), requestDeadlineMs)
  const signal = AbortSignal.any([request.signal, deadline.signal])
  const timeout = Promise.withResolvers<Response>()
  const expired = () => timeout.resolve(jsonResponse({ error: "deadline_exceeded", outcome: "unconfirmed" }, 504))
  if (signal.aborted) expired()
  else signal.addEventListener("abort", expired, { once: true })
  try {
    return signal.aborted ? await timeout.promise : await Promise.race([timeout.promise, run(signal)])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", expired)
  }
}

/**
 * Runs one request in its own fiber. When the client goes away the fiber is
 * interrupted, which stops any tool the request started instead of letting it
 * run on for a reply nobody will read.
 */
const respond = async (router: HttpRouter["Service"], request: Request): Promise<Response> => {
  const exit = await Effect.runPromiseExit(router.handle(request), { signal: request.signal })
  return Exit.isSuccess(exit) ? exit.value : internalError()
}

/**
 * The Bun HTTP server defaults to loopback. Each request runs through the router. The
 * server stops when the layer ends.
 */
export const HttpServerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ApiConfig
    const { port, host, origin, tls, dataDirectory } = config
    const { kysely } = yield* Database
    const auth = yield* Auth
    const router = yield* HttpRouter
    const keys = yield* Effect.try({
      try: () => syncKeys(dataDirectory),
      catch: () => new HttpListenError({ port, cause: "Check the Somna synchronization key." })
    })
    const location = yield* Effect.try({
      try: () => storeLocation(dataDirectory, keys.recovery),
      catch: () => new HttpListenError({ port, cause: "Check the recovery evidence and active store path." })
    })
    const journal = yield* Effect.acquireRelease(
      Effect.tryPromise(() => openJournal(join(location.path, "dreams.db"), keys.journal)),
      (db) => Effect.promise(() => db.close())
    )
    const voice = yield* VoiceApi
    const sync = yield* Effect.acquireRelease(
      Effect.sync(() => syncApi(config, auth, kysely, journal, keys, location.path, location.epoch, location.adopted, voice.halt)),
      (service) => Effect.promise(() => service.close())
    )

    voice.bindSource(sync.voiceSource)

    const push = yield* Effect.try({
      try: pushTransport,
      catch: () => new HttpListenError({ port, cause: "Check the reviewed Web Push configuration." })
    })
    const reminders = yield* Effect.acquireRelease(
      Effect.sync(() => startDispatcher(kysely, keys.reminders, push)),
      service => Effect.promise(() => service.close())
    )
    const management = yield* Effect.acquireRelease(
      Effect.sync(() => accountRoutes(config, auth, kysely, keys.recovery, sync, keys.reminders, push)),
      routes => Effect.sync(routes.stop)
    )
    const protectedWork = new Map<AbortController, Headers>()
    async function revoked() {
      await reminders.revalidate()
      await sync.revalidate()
      for (const [controller, headers] of protectedWork) {
        const session = await Effect.runPromiseExit(auth.session(headers))
        if (!Exit.isSuccess(session) || !session.value) controller.abort()
      }
    }

    async function dispatch(request: Request, signal = request.signal) {
      const path = new URL(request.url).pathname
      if (path.startsWith("/api/voice/")) {
        const controller = new AbortController()
        protectedWork.set(controller, new Headers({ cookie: request.headers.get("cookie") ?? "" }))
        try {
          const signal = AbortSignal.any([controller.signal, request.signal])
          return await respond(router, new Request(request, { signal }))
        } finally { protectedWork.delete(controller) }
      }
      const response = path.startsWith("/api/account/") ? await management.handle(request, signal) : await respond(router, request)
      if (response.ok && ["/api/account/revoke", "/api/account/close", "/api/account/register",
        "/api/auth/sign-out", "/api/auth/somna/reset", "/api/auth/somna/password"].includes(path)) {
        await revoked()
      }
      if (response.ok && path === "/api/account/reminders") await reminders.revalidate()
      return response
    }
    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve<SocketSession>({
            hostname: host,
            ...(tls ? { tls } : {}),
            port,
            // Voice analysis can hold a request for minutes; an idle connection is otherwise closed sooner.
            idleTimeout: 255,
            websocket: sync.websocket,
            fetch: (request, server) => {
              const path = new URL(request.url).pathname
              if (path.startsWith("/api/sync/")) return withinDeadline(request, signal => sync.handle(request, server, signal))
              if (path.startsWith("/api/account/")) return withinDeadline(request, signal => dispatch(request, signal))
              return dispatch(request)
            },
            error: internalError
          }),
        catch: (cause) => new HttpListenError({ port, cause })
      }),
      (server) => Effect.promise(() => server.stop(true))
    )

    if (server.port !== port) {
      yield* Effect.sync(() => server.stop())
      return yield* new HttpListenError({ port, cause: new Error(`could not bind ${host}:${port}`) })
    }

    yield* Effect.logInfo(`Somna API available at ${origin}`)
  })
).pipe(Layer.provide(HttpRouter.layer))
