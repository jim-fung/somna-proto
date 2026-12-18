import { Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { Activity, checkCleanup, historyEvent, historyPrefix, liveActivity } from "../capture/LiveHistory.ts"
import { AppRoute } from "../routes.ts"
import { cancelDeferred, queueEvent, Ticket, waiting } from "./Deferred.ts"

const Message = UiSchema.TaggedEnum({
  Changed: {}, Cancel: { id: Schema.String, nonce: Schema.String },
  Check: { key: Schema.String },
  Read: { tickets: Schema.Array(Ticket), history: Schema.Array(Activity) }
})
class Tickets extends Command.Service<Tickets>()("somna/review/Tickets", {
  args: { owner: Schema.String, check: Schema.optionalKey(Schema.String), cancel: Schema.optionalKey(Schema.Struct({ id: Schema.String, nonce: Schema.String })) },
  success: Message
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ owner, cancel, check }) => Effect.promise(async () => {
    if (check) await checkCleanup(owner, check)
    if (cancel) cancelDeferred(owner, cancel.id, cancel.nonce)
    return Message.Read({ tickets: waiting(owner), history: liveActivity(owner) })
  })))
}

const stamp = Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
export const QueueView = Html.component({
  name: "VoiceQueue",
  model: Schema.Struct({ tickets: Schema.Array(Ticket), history: Schema.Array(Activity) }), message: Message, restore: false,
  props: Schema.Struct({ owner: Schema.String, recording: Schema.optionalKey(Schema.String) })
}).make({
  init: $ => $.set({ tickets: [], history: [] }).run(Tickets.make({ owner: $.props.owner })),
  update: {
    Read: (_, { tickets, history }) => ({ tickets, history }),
    Check: ($, { key }) => $.run(Tickets.make({ owner: $.props.owner, check: key })),
    Changed: $ => $.run(Tickets.make({ owner: $.props.owner })),
    Cancel: ($, { id, nonce }) => $.run(Tickets.make({ owner: $.props.owner, cancel: { id, nonce } }))
  },
  subscriptions: () => [
    Subscription.make("activity", Stream.fromEventListener(window, historyEvent).pipe(Stream.map(() => Message.Changed()))),
    Subscription.make("requests", Stream.fromEventListener(window, queueEvent).pipe(Stream.map(() => Message.Changed()))),
    Subscription.make("changed-tabs", Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
      Stream.filter(e => !e.key || e.key.startsWith(historyPrefix) || e.key.startsWith("somna.voice.wait.v1:")), Stream.map(() => Message.Changed())))
  ],
  view: (h, model) => {
    const history = model.history.filter(t => !h.props.recording || t.id === h.props.recording)
    const tickets = model.tickets.filter(t => !h.props.recording || t.id === h.props.recording)
    if (!tickets.length && !history.length) return h.span.attr("hidden", "")
    return h.section.class("vr-section").children(
      tickets.length > 0 && h.h2.class("vr-heading").children("Voice requests on this device"),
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
      )),
      history.length > 0 && h.details.children(
        h.summary.children("Live activity on this device · " + history.length),
        h.p.class("vr-note").children("Approximate ranges within each recording. Activity survives discard until its cutoff. A worker finishing does not prove that every temporary file was erased."),
        history.map(t => h.div.class("vr-tool").key(t.key).children(
          h.strong.children(t.title),
          h.p.class("vr-note").children(t.recipient),
          h.p.class("vr-note").children(t.timing),
          t.ranges && h.p.class("vr-note").children(t.ranges),
          h.p.class("vr-note").attr("role", "status").children(t.status),
          t.check && Button(h, { variant: "ghost", size: "sm", onPress: Message.Check({ key: t.key }) }).children("Check cleanup")
        ))
      )
    )
  }
}).pipe(Component.provide(Tickets.layer))
