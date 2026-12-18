import { Effect, Schema, Stream } from "effect"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

declare const SOMNA_RELEASE_TOKEN: string
type Graphic = typeof import("./graphic.ts")

// Cache only the verified renderer, never a selection or a user's data.
let draw: Graphic["drawTimeline"] | undefined
const load = Effect.tryPromise(async () => {
  // A browser can remember failed imports for the lifetime of the tab.
  // A fresh query retries the same integrity-checked service worker asset.
  const path = "/timeline.js?load=" + crypto.randomUUID()
  const graphic: Graphic = await import(path)
  if (graphic.release !== SOMNA_RELEASE_TOKEN || typeof graphic.drawTimeline !== "function") {
    throw new Error("Timeline unavailable for this release")
  }
  return graphic.drawTimeline
}).pipe(Effect.timeout("10 seconds"))

const Message = UiSchema.TaggedEnum({ Retry: {}, Loaded: {}, Failed: {}, Open: {} })
const State = Schema.Literals(["loading", "failed", "recovered", "open"])

/** The text counts and the source list live outside this optional view. */
export const Timeline = Html.component({
  name: "PatternsTimeline",
  props: Schema.Struct({
    current: Schema.Array(Schema.Number), previous: Schema.Array(Schema.Number),
    first: Schema.String, last: Schema.String, sources: Schema.String
  }),
  model: Schema.Struct({ state: State, attempt: Schema.Number }),
  message: Message,
  restore: false
}).make({
  init: () => ({ state: draw ? "open" : "loading", attempt: 0 }),
  update: {
    Retry: ($) => $.evolve({ state: "loading", attempt: (n) => n + 1 }),
    Loaded: ($) => $.evolve({ state: $.model.attempt > 0 ? "recovered" : "open" }),
    Failed: ($) => $.evolve({ state: "failed" }),
    Open: ($) => $.evolve({ state: "open" })
  },
  subscriptions: ({ model }) => [
    model.state === "loading" && Subscription.make("graphic", model.attempt, () => Stream.fromEffect(load.pipe(
      Effect.match({
        onSuccess: (renderer) => { draw = renderer; return Message.Loaded() },
        onFailure: () => Message.Failed()
      })
    )))
  ],
  view: (h, model) => {
    const status = (text: string) => h.p.class("pattern-note").attr("role", "status").children(text)
    if (model.state === "loading") return status("Loading the timeline…")
    if (model.state === "open" && draw) {
      try {
        return draw(h, h.props)
      } catch {
        // A rendering failure also leaves the list and the retry action available.
      }
    }
    const ready = model.state === "recovered"
    return h.div.children(
      status(ready ? "Timeline ready for this version of Somna." :
        "Timeline unavailable. Offline setup is incomplete. Your selection and the list are still here."),
      h.div.class("pattern-actions").children(
        h.button.class("mn-btn mn-btn-ghost mn-btn-sm").on("click", ready ? Message.Open() : Message.Retry())
          .children(ready ? "Open the timeline" : "Check again when online"),
        h.a.class("quiet-link").attr("href", "#" + h.props.sources).children(ready ? "Use the list" : "Show matches")
      )
    )
  }
})
