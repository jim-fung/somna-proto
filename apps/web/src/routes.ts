import { Route } from "effect/ui"
import { Schema } from "effect"

/**
 * Somna's typed routes. Private destinations carry no journal content: the
 * only parameter is an opaque entry id. `/*` is the safe default.
 */
export const AppRoute = Route.union({
  Home: Route.make("/"),
  Capture: Route.make("/capture"),
  Record: Route.make("/record"),
  ReviewQueue: Route.make("/review"),
  Review: Route.make("/review/:id", { params: { id: Schema.String } }),
  Logbook: Route.make("/logbook"),
  Dream: Route.make("/dreams/:id", { params: { id: Schema.String } }),
  Patterns: Route.make("/patterns"),
  Trainer: Route.make("/trainer"),
  Settings: Route.make("/settings"),
  SignIn: Route.make("/signin"),
  Help: Route.make("/help"),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type
