import { Context, Effect, Layer } from "effect"
import { realpath, stat } from "node:fs/promises"
import { extname, join, sep } from "node:path"
import { cacheControl, contentSecurityPolicy, isolationHeaders } from "./headers.ts"

const contentTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4"
}

/**
 * Decoded path segments, or null when the path is malformed, contains a
 * separator, control or parent segment after decoding, or names a dotfile.
 */
const splitPath = (pathname: string): ReadonlyArray<string> | null => {
  const parts: Array<string> = []
  for (const raw of pathname.split("/")) {
    if (raw === "") continue
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    if (
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      segment.includes("/") ||
      segment.includes("\\") ||
      segment.includes("\0")
    ) {
      return null
    }
    parts.push(segment)
  }
  return parts
}

const respond = (body: string, status: number, headers: Record<string, string> = {}): Response =>
  new Response(body, {
    status,
    headers: { ...isolationHeaders, "Content-Type": "text/plain; charset=utf-8", ...headers }
  })

/** A weak validator from size and modification time, so `no-cache` revalidation is cheap. */
const etagOf = (path: string): string => `W/"${Bun.file(path).size}-${Bun.file(path).lastModified}"`

const file = (request: Request, path: string, cache: string): Response => {
  const etag = etagOf(path)
  const headers = {
    ...isolationHeaders,
    "Content-Type": contentTypes[extname(path)] ?? "application/octet-stream",
    "Cache-Control": cache,
    ETag: etag,
    ...(extname(path) === ".html" ? { "Content-Security-Policy": contentSecurityPolicy } : {})
  }
  // Weak comparison: the W/ prefix on either side is ignored.
  const asked = request.headers.get("If-None-Match")
  const unchanged = asked !== null &&
    asked.split(",").some((candidate) => candidate.trim().replace(/^W\//, "") === etag.replace(/^W\//, ""))
  if (unchanged) return new Response(null, { status: 304, headers })
  return new Response(request.method === "HEAD" ? null : Bun.file(path), { status: 200, headers })
}

/**
 * The real path of `candidate` when it is a file inside the real `root`.
 * Symlinks are followed first, so a link pointing outside the build is refused.
 */
const fileInside = async (root: string, candidate: string): Promise<string | null> => {
  try {
    const [realRoot, real] = await Promise.all([realpath(root), realpath(candidate)])
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null
    return (await stat(real)).isFile() ? real : null
  } catch {
    return null
  }
}

const serve = Effect.fn("StaticFiles.serve")(function* (root: string, request: Request) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return respond("Method not allowed", 405, { Allow: "GET, HEAD" })
  }
  const pathname = new URL(request.url).pathname
  const parts = splitPath(pathname)
  if (parts === null) return respond("Bad request", 400)
  // Never publish debugging artifacts, even if an old build left one behind.
  if (parts.some(part => part.toLowerCase().endsWith(".map"))) return respond("Not found", 404)
  // The browser must always revalidate the service worker script, never reuse it.
  const cache = pathname === "/sw.js" ? cacheControl.serviceWorker : cacheControl.static

  // "/" and any directory that has one serve its index.html.
  const target = join(root, ...parts)
  const found = yield* Effect.promise(() => fileInside(root, target))
  const indexed = found ?? (yield* Effect.promise(() => fileInside(root, join(target, "index.html"))))
  if (indexed?.toLowerCase().endsWith(".map")) return respond("Not found", 404)
  if (indexed !== null) return file(request, indexed, cache)

  // Client fallback: a navigation to an unknown path loads the app shell.
  // Requests for a named file are answered honestly so a missing asset shows up.
  const last = parts.at(-1)
  const isNavigation =
    (last === undefined || extname(last) === "") && request.headers.get("Accept")?.includes("text/html") === true
  if (isNavigation) {
    const index = yield* Effect.promise(() => fileInside(root, join(root, "index.html")))
    if (index !== null) return file(request, index, cache)
    return respond("The client build is missing. Run: bun run build", 503, { "Cache-Control": cacheControl.private })
  }
  return respond("Not found", 404, { "Cache-Control": cacheControl.private })
})

/**
 * Serves the built client from one directory. Only real files inside that
 * directory are reachable; nothing is logged about the request.
 */
export class StaticFiles extends Context.Service<StaticFiles, {
  readonly handle: (request: Request) => Effect.Effect<Response, never>
}>()("somna.api.StaticFiles") {
  static readonly layer = (directory: string) =>
    Layer.sync(StaticFiles, () => {
      const root = join(directory)
      return StaticFiles.of({
        handle: (request) =>
          serve(root, request).pipe(
            Effect.catch(() =>
              Effect.succeed(respond("Internal server error", 500, { "Cache-Control": cacheControl.private }))
            )
          )
      })
    })
}
