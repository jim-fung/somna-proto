import { Context, Effect, Exit, Layer, Schema } from "effect"
import { ApiConfig } from "../config.ts"
import { isolationHeaders } from "./headers.ts"
import { HttpRouter } from "./router.ts"

export class HttpListenError extends Schema.TaggedError<HttpListenError>()("HttpListenError", {
  port: Schema.Number,
  cause: Schema.Defect()
}) {}

const internalError = (): Response =>
  new Response("Internal server error", {
    status: 500,
    headers: { ...isolationHeaders, "Content-Type": "text/plain; charset=utf-8" }
  })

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
    const { port, host, origin, tls } = yield* ApiConfig
    const router = yield* HttpRouter

    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            hostname: host,
            ...(tls ? { tls } : {}),
            port,
            // Voice analysis can hold a request for minutes; an idle connection is otherwise closed sooner.
            idleTimeout: 255,
            fetch: (request) => respond(router, request),
            error: internalError
          }),
        catch: (cause) => new HttpListenError({ port, cause })
      }),
      (server) => Effect.sync(() => server.stop())
    )

    if (server.port !== port) {
      yield* Effect.sync(() => server.stop())
      return yield* new HttpListenError({ port, cause: new Error(`could not bind ${host}:${port}`) })
    }

    yield* Effect.logInfo(`Somna API available at ${origin}`)
  })
).pipe(Layer.provide(HttpRouter.layer))
