import { Schema } from "effect"
import { Head, Router, UiSchema } from "effect/ui"
import { Html, HtmlHead } from "effect/ui/html"
import { AppRoute } from "./routes.ts"

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute }
})

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage
}).make({
  init: ($) => ({ route: $.props.route }),
  update: ($, { route }) => ({ route }),
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  head: () => [Head.titleTemplate((title) => (title === undefined ? "Somna" : `${title} · Somna`)), HtmlHead.lang("en")],
  view: (h, { route }) =>
    h.div.class("app").children(
      h.div.class("app-card").children(
        h.main.class("main").id("main").children(
          AppRoute.match(route, {
            Home: () => h.h1("Somna"),
            Capture: () => h.h1("Capture"),
            Logbook: () => h.h1("Logbook"),
            Dream: ({ params }) => h.h1(`Dream ${params.id}`),
            Patterns: () => h.h1("Patterns"),
            Settings: () => h.h1("Settings"),
            SignIn: () => h.h1("Sign in"),
            Help: () => h.h1("Help"),
            NotFound: () => h.h1("Page not found")
          })
        )
      )
    )
})
