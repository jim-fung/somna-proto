import { Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { AppRoute } from "../routes.ts"
import { cancelDeferred, queueEvent, Ticket, waiting } from "./Deferred.ts"

const Message = UiSchema.TaggedEnum({
  Changed: {}, Cancel: { id: Schema.String, nonce: Schema.String },
  Read: { tickets: Schema.Array(Ticket) }
})
class Tickets extends Command.Service<Tickets>()("somna/review/Tickets", {
  args: { owner: Schema.String, cancel: Schema.optionalKey(Schema.Struct({ id: Schema.String, nonce: Schema.String })) },
  success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ owner, cancel }) => Effect.sync(() => {
    if (cancel) cancelDeferred(owner, cancel.id, cancel.nonce)
    return Message.Read({ tickets: waiting(owner) })
  })))
}

const stamp = Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
export const QueueView = Html.component({
  name: "VoiceQueue",
  model: Schema.Array(Ticket), message: Message, restore: false,
  props: Schema.Struct({ owner: Schema.String, recording: Schema.optionalKey(Schema.String) })
}).make({
  init: $ => $.set([]).run(Tickets.make({ owner: $.props.owner })),
  update: {
    Read: (_, { tickets }) => tickets,
    Changed: $ => $.run(Tickets.make({ owner: $.props.owner })),
    Cancel: ($, { id, nonce }) => $.run(Tickets.make({ owner: $.props.owner, cancel: { id, nonce } }))
  },
  subscriptions: () => [
    Subscription.make("requests", Stream.fromEventListener(window, queueEvent).pipe(Stream.map(() => Message.Changed()))),
    Subscription.make("changed-tabs", Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
      Stream.filter(e => !e.key || e.key.startsWith("somna.voice.wait.v1:")), Stream.map(() => Message.Changed())))
  ],
  view: (h, model) => {
    const tickets = model.filter(t => !h.props.recording || t.id === h.props.recording)
    if (!tickets.length) return h.span.attr("hidden", "")
    return h.section.class("vr-section").children(
      h.h2.class("vr-heading").children("Voice requests on this device"),
      tickets.map(t => h.div.class("vr-tool").key(t.nonce).children(
        h.strong.children(t.purpose === "tone" ? "Vocal tone" : "Transcription", " · ", stamp.format(t.at)),
        h.p.class("vr-note").attr("role", "status").children(
          t.state === "waiting" ? "Waiting for Somna to finish syncing. Keep this app open when connected."
            : t.state === "sending" ? "Processing. Audio may already have reached the server."
            : "No result was saved. Open the recording to request a new attempt."),
        h.div.class("vr-actions").children(
          !h.props.recording && h.a.class("quiet-link").attr("href", AppRoute.Review.href({ params: { id: t.id } })).children("Open recording"),
          Button(h, { variant: "ghost", size: "sm", onPress: Message.Cancel({ id: t.id, nonce: t.nonce }) })
            .children(t.state === "interrupted" ? "Dismiss" : "Cancel request")
        )
      ))
    )
  }
}).pipe(Component.provide(Tickets.layer))
