import { createHash } from "node:crypto"

/**
 * Headers for cross-origin isolation and containment. The browser database
 * worker needs `SharedArrayBuffer`, which the browser only provides when every
 * document, worker and response on the origin is isolated the same way.
 */
export const isolationHeaders: Readonly<Record<string, string>> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
}

// Effect UI 4.2.1 sets these fixed attributes for route announcements and
// modal focus, scrolling and dismissal. Keep all other inline styles blocked.
const modalSelection = "user-select:none;-webkit-user-select:none"
const effectStyles = [
  "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0",
  "position:fixed;inset:0;width:auto;height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;overflow:visible;background:transparent;color:inherit",
  modalSelection,
  "--nested-dialogs:0",
  `position:fixed;inset:0;z-index:-2;${modalSelection}`,
  `${modalSelection};pointer-events:none`,
  "pointer-events:none"
].map((style) => `'sha256-${createHash("sha256").update(style).digest("base64")}'`)

/** Only same-origin scripts, styles, workers and fonts; WebAssembly is allowed for Turso. */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  `style-src-attr 'unsafe-hashes' ${effectStyles.join(" ")}`,
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join("; ")

export const cacheControl = {
  /** Revalidate with the server every time; the service worker holds the offline copy. */
  static: "no-cache",
  serviceWorker: "no-cache",
  /** Anything under /api, above all sessions and account traffic. */
  private: "no-store"
} as const

/** A JSON answer under /api: isolated like every response and never cached. */
export const jsonResponse = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      ...isolationHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl.private
    }
  })
