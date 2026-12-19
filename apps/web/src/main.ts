import { Effect, Layer } from "effect"
import { Router } from "effect/ui"
import { BrowserHost, BrowserRouter } from "effect/ui/html"
import { App } from "./App.ts"
import { manageRelease } from "./install/Release.ts"
import { AppRoute } from "./routes.ts"

// The entry module defines no components. It provides only platform Layers:
// the browser Router and the mount. `restore: false` keeps every private view
// (drafts, routes, journal state) out of what Back, forward and a reload bring back.
const Main = Layer.suspend(() =>
  BrowserHost.mount(
    App,
    Router.props(AppRoute),
    document.getElementById("app")!,
    {
      fallback: (_failure, h) => h.main.class("shield").children(
        h.p.class("shield-note").children("Somna couldn't open. Reload this page or check the installation."),
        h.a.class("quiet-link").attr("href", "/help.html").children("Install help")
      )
    }
  )
).pipe(Layer.provide(BrowserRouter.layer({ routes: AppRoute, restore: false })))

Effect.runFork(Layer.launch(Main))

// The service worker serves the installed shell offline. It is generated at build time,
// and it trusts a new release only once its database worker has opened the journal here.
manageRelease()
