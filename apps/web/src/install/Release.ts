/** The controlling release remains provisional until this tab has read the
 * real account's pending operations from the reopened journal and received an
 * authenticated server pull. Only that proves the queued-operation formats of
 * this release against the server API, so only then may the worker retire the
 * previous shell's cache. Never create a synthetic account or take the
 * journal lock just to register a release. */
declare const SOMNA_RELEASE_TOKEN: string
const token = typeof SOMNA_RELEASE_TOKEN === "string" ? SOMNA_RELEASE_TOKEN : ""
let syncVerified = false
let confirmed = false
let checking = false

async function confirmRelease() {
  const worker = navigator.serviceWorker?.controller
  if (!worker || !syncVerified || confirmed || checking || !navigator.onLine || !token) return
  checking = true
  const channel = new MessageChannel()
  const timer = setTimeout(() => { channel.port1.close(); checking = false }, 12_000)
  channel.port1.onmessage = event => {
    confirmed = event.data?.type === "SOMNA_READY" && navigator.serviceWorker.controller === worker
    clearTimeout(timer)
    channel.port1.close()
    checking = false
  }
  try {
    worker.postMessage({ type: "SOMNA_READY", token }, [channel.port2])
  } catch {
    clearTimeout(timer)
    channel.port1.close()
    checking = false
  }
}

export function releaseProven() {
  syncVerified = true
  void confirmRelease()
}

export function manageRelease() {
  if (!("serviceWorker" in navigator)) return
  const container = navigator.serviceWorker
  window.addEventListener("online", confirmRelease)
  container.addEventListener("controllerchange", () => { confirmed = false; void confirmRelease() })
  const install = () => {
    void container.register("/sw.js", { updateViaCache: "none" }).catch(() => undefined)
    void confirmRelease()
  }
  if (document.readyState === "complete") install()
  else window.addEventListener("load", install, { once: true })
}
