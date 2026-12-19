import { bindingKey, lockKey } from "./Binding.ts"

/**
 * A browser may freeze a document before Effect UI gets another render.
 * Conceal it in the lifecycle event itself, then let Access decide whether
 * the mounted editor can be shown again. No journal content is copied.
 */
let visit = 0
let privateWork = new AbortController()

export const currentVisit = () => visit
export const privateSignal = () => privateWork.signal
export const suspendedEvent = "somna:suspended"
export const eligibleEvent = "somna:eligible"

export const watchVisits = (change: (id: number, away: boolean) => void) => {
  const events = new AbortController()
  const options = { signal: events.signal, capture: true }
  let away = false
  const suspend = () => {
    if (away) return
    away = true
    ++visit
    document.documentElement.setAttribute("data-suspended", "")
    document.getElementById("app")?.setAttribute("inert", "")
    document.title = "Somna"
    privateWork.abort()
    // Stop buffered media even if the player subscription cannot finish
    // disposal until after a browser page-cache restoration.
    for (const media of document.querySelectorAll("audio,video")) {
      if (!(media instanceof HTMLMediaElement)) continue
      media.pause()
      const url = media.src
      media.removeAttribute("src")
      media.load()
      if (url.startsWith("blob:")) URL.revokeObjectURL(url)
    }
    window.dispatchEvent(new Event(suspendedEvent))
    change(visit, true)
  }
  const resume = () => {
    if (!away || document.hidden) return
    away = false
    change(++visit, false)
  }
  // A verified lock or a replaced owner can also arrive in a visible
  // window. Conceal it before the storage subscription retires the tree.
  window.addEventListener("storage", event => {
    if (away || privateWork.signal.aborted) return
    if (event.key === bindingKey || event.key === null || (event.key === lockKey && event.newValue !== null)) {
      suspend()
      resume()
    }
  }, options)
  // An old render may still try to write its route title while concealed.
  const title = new MutationObserver(() => {
    if (privateWork.signal.aborted && document.title !== "Somna") document.title = "Somna"
  })
  title.observe(document.head, { childList: true, subtree: true, characterData: true })
  document.addEventListener("visibilitychange", () => document.hidden ? suspend() : resume(), options)
  document.addEventListener("freeze", suspend, options)
  document.addEventListener("resume", resume, options)
  window.addEventListener("pagehide", suspend, options)
  window.addEventListener("pageshow", event => {
    if (event.persisted && !privateWork.signal.aborted) suspend()
    resume()
  }, options)
  if (document.hidden) suspend()
  return () => {
    events.abort()
    title.disconnect()
  }
}

/** Only after a matching Access render can a new foreground task start. */
export function reveal(id: number) {
  if (document.hidden || id !== visit || !privateWork.signal.aborted) return
  privateWork = new AbortController()
  document.getElementById("app")?.removeAttribute("inert")
  document.documentElement.removeAttribute("data-suspended")
  window.dispatchEvent(new Event(eligibleEvent))
}
