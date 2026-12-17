import { Context, Effect, Layer, Schema } from "effect"
import { ApiConfig } from "../config.ts"
import { isolationHeaders } from "./headers.ts"
import { HttpRouter } from "./router.ts"

export class HttpListenError extends Schema.TaggedError<HttpListenError>()("somna.api.HttpListenError", {
  port: Schema.Number,
  cause: Schema.Defect()
}) {}

/**
 * The Bun HTTP server on loopback. Each request runs through the router; the
 * server stops when the layer ends.
 */
export const HttpServerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { port, host } = yield* ApiConfig
    const router = yield* HttpRouter

    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          Bun.serve({
            hostname: host,
            port,
            // Voice analysis can hold a request for minutes; an idle connection is otherwise closed sooner.
            idleTimeout: 255,
            fetch: (request) => Effect.runPromise(router.handle(request)),
            error: () =>
              new Response("Internal server error", {
                status: 500,
                headers: { ...isolationHeaders, "Content-Type": "text/plain; charset=utf-8" }
              })
          }),
        catch: (cause) => new HttpListenError({ port, cause })
      }),
      (server) => Effect.sync(() => server.stop())
    )

    if (server.port !== port) {
      yield* Effect.sync(() => server.stop())
      return yield* new HttpListenError({ port, cause: new Error(`could not bind ${host}:${port}`) })
    }

    yield* Effect.logInfo(`Somna API listening on http://localhost:${server.port}`)
  })
).pipe(Layer.provide(HttpRouter.layer))
