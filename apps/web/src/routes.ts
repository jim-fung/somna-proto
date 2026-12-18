import { Route } from "effect/ui"
import { Schema } from "effect"

/**
 * Somna's typed routes. Private destinations carry no journal content: the
 * only parameter is an opaque entry id. `/*` is the safe default. A dream's
 * page may name the optional section to open on arrival: one fixed word,
 * never a word of the dream or a note.
 */
export const AppRoute = Route.union({
  Home: Route.make("/"),
  Capture: Route.make("/capture"),
  Record: Route.make("/record"),
  ReviewQueue: Route.make("/review"),
  Review: Route.make("/review/:id", { params: { id: Schema.String } }),
  Logbook: Route.make("/logbook"),
  Dream: Route.make("/dreams/:id", {
    params: { id: Schema.String },
    search: { section: Schema.optionalKey(Schema.Literals(["reflection", "mythology"])) }
  }),
  Patterns: Route.make("/patterns"),
  Trainer: Route.make("/trainer"),
  Settings: Route.make("/settings"),
  SignIn: Route.make("/signin"),
  Help: Route.make("/help"),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type
