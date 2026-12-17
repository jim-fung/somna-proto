import { Context, Effect, Layer, Schema } from "effect"
import { AUTH_BASE_PATH, Auth, AuthUnavailable } from "../../../../packages/auth/src/index.ts"
import { Accounts, AccountView, ServiceUnavailable, StatusReport } from "../accounts.ts"
import { VoiceApi, VoiceRejection } from "../voice.ts"
import { cacheControl, isolationHeaders, jsonResponse } from "./headers.ts"
import { StaticFiles } from "./static.ts"

/** Upper bound for one request. Sign-up and sign-in hash passwords, so it is generous. */
const requestDeadline = "20 seconds"
/** A whole recording can take minutes to transcribe; the server keeps the connection open just as long. */
const analyzeDeadline = "250 seconds"

const isApi = (pathname: string): boolean => pathname === "/api" || pathname.startsWith("/api/")

/** Applies isolation to every response and keeps everything under /api out of caches. */
const finalise = (pathname: string, response: Response): Response => {
  const headers = {
    ...isolationHeaders,
    ...(isApi(pathname) ? { "Cache-Control": cacheControl.private } : {})
  }
  try {
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value)
    return response
  } catch {
    // A response whose headers are fixed: rebuild it with the same body and status.
    const merged = new Headers(response.headers)
    for (const [name, value] of Object.entries(headers)) merged.set(name, value)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: merged })
  }
}

/**
 * Maps a request to a service. `/api/auth` belongs to Better Auth; every other
 * `/api` path is answered here and never falls back to the client shell.
 * Nothing about a failed request is logged beyond a fixed label.
 */
export class HttpRouter extends Context.Service<HttpRouter, {
  readonly handle: (request: Request) => Effect.Effect<Response, never>
}>()("somna.api.HttpRouter") {
  static readonly layer = Layer.effect(
    HttpRouter,
    Effect.gen(function* () {
      const auth = yield* Auth
      const accounts = yield* Accounts
      const files = yield* StaticFiles
      const voice = yield* VoiceApi

      const route = (request: Request, pathname: string): Effect.Effect<Response, AuthUnavailable | ServiceUnavailable | VoiceRejection> => {
        if (pathname === AUTH_BASE_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
          return auth.handle(request)
        }
        if (pathname === "/api/voice/analyze" || pathname === "/api/voice/status") return voice.handle(request, pathname)
        if (pathname === "/api/status") {
          return Effect.gen(function* () {
            if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405)
            const report: StatusReport = yield* accounts.status
            return jsonResponse(Schema.encodeSync(StatusReport)(report), 200)
          })
        }
        if (pathname === "/api/account") {
          return Effect.gen(function* () {
            if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405)
            const view = yield* accounts.current(request.headers).pipe(
              Effect.catchTag("NotSignedIn", () => Effect.succeed(null))
            )
            return view === null
              ? jsonResponse({ error: "not_signed_in" }, 401)
              : jsonResponse(Schema.encodeSync(AccountView)(view), 200)
          })
        }
        if (isApi(pathname)) return Effect.succeed(jsonResponse({ error: "not_found" }, 404))
        return files.handle(request)
      }

      const failed = (code: string, status: number, label: string) =>
        Effect.gen(function* () {
          yield* Effect.logError(`Request failed: ${label}`)
          return jsonResponse({ error: code }, status)
        })

      return HttpRouter.of({
        handle: (request) => {
          const pathname = new URL(request.url).pathname
          return route(request, pathname).pipe(
            Effect.timeout(pathname === "/api/voice/analyze" ? analyzeDeadline : requestDeadline),
            Effect.map((response) => finalise(pathname, response)),
            Effect.catchTags({
              VoiceRejection: (error) => Effect.succeed(jsonResponse({ error: error.code }, error.status)),
              TimeoutError: () => failed("deadline_exceeded", 504, "deadline"),
              AuthUnavailable: (error) => failed("unavailable", 503, `auth ${error.operation}`),
              ServiceUnavailable: (error) => failed("unavailable", 503, `service ${error.service}`)
            }),
            Effect.catch(() => failed("internal_error", 500, "defect"))
          )
        }
      })
    })
  )
}
