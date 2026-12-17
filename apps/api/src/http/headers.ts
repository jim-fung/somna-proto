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

/** Only same-origin scripts, styles, workers and fonts; WebAssembly is allowed for Turso. */
export const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  // The browser router's live region sets one constant inline style. Authorise
  // exactly that style by its hash; no other style attribute is allowed.
  "style-src-attr 'unsafe-hashes' 'sha256-gzr7iuo+1OKHKARuhRbRXVsm9Vo1sd5L4gOzCBRZhNU='",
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
