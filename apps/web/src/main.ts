import { Effect, Layer } from "effect"
import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { App } from "./App.ts"
import { AppRoute } from "./routes.ts"

// The entry module defines no components. It provides only platform Layers:
// the browser Router and the mount. `restore: false` keeps every private view
// (drafts, routes, journal state) out of what Back, forward and a reload bring back.
const Main = Layer.suspend(() =>
  BrowserHost.mount(
    App,
    Router.props(AppRoute),
    document.getElementById("app")!,
    // A crashed root shows a neutral surface, never a half-drawn journal.
    {
      fallback: (_failure, h) =>
        h.div.class("shield").children(
          h.p.class("shield-note").children("Somna couldn't open. Reload the page to try again.")
        )
    }
  )
).pipe(Layer.provide(BrowserRouter.layer({ routes: AppRoute, restore: false })))

Layer.launch(Main).pipe(Effect.runFork)

// The service worker serves the installed shell offline. It is generated at build time.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined)
  })
}
