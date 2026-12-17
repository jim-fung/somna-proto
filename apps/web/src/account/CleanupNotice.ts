import { Effect, Layer, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/Moonlight.ts"
import { closureEvent, closures, dismissClosure, finished, isClosureKey, rememberClosure, refreshClosure } from "./Devices.ts"

/** What the notice shows. `receipt` is null while there is no closure to report. */
const NoticeModel = Schema.Struct({
  receipt: Schema.NullOr(Schema.String),
  remaining: Schema.Number,
  complete: Schema.Boolean,
  checking: Schema.Boolean
})
type NoticeModel = typeof NoticeModel.Type

const NoticeMessage = UiSchema.TaggedEnum({
  Read: { receipt: Schema.NullOr(Schema.String), remaining: Schema.Number, complete: Schema.Boolean },
  ClickedRefresh: {},
  ClickedDismiss: {}
})

/** Reads the closure status kept on this phone and, with the closure handle, the server's current answer. */
class ReadClosure extends Command.Service<ReadClosure>()("somna/account/ReadClosure", { success: NoticeMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(() =>
    Effect.promise(async () => {
      const closure = closures()[0]
      if (closure === undefined) return NoticeMessage.Read({ receipt: null, remaining: 0, complete: false })
      // Offline the last status kept here is shown as it was.
      const record = await refreshClosure(closure).catch(() => null)
      const current = closures().find(entry => entry.ownerId === closure.ownerId)
      if (!current) return NoticeMessage.Read({ receipt: null, remaining: 0, complete: false })
      if (record?.receiptToken && record.receiptToken === current.record.receiptToken) rememberClosure(closure.ownerId, record)
      const shown = record ?? closure.record
      return NoticeMessage.Read({ receipt: shown.receipt ?? null, remaining: shown.remaining ?? 0, complete: finished(shown) })
    })
  ))
}

/** Forgets a finished deletion. Nothing else is kept or sent. */
class ForgetClosure extends Command.Service<ForgetClosure>()("somna/account/ForgetClosure", {
  args: { receipt: Schema.String }, success: NoticeMessage
}) {
  static readonly layer = this.toLayer(Effect.sync(() => ({ receipt }) =>
    Effect.sync(() => {
      for (const closure of closures()) if (closure.record.receipt === receipt) dismissClosure(closure.ownerId)
      return NoticeMessage.ClickedRefresh()
    })
  ))
}

const describe = (model: NoticeModel): string => {
  if (model.complete) return "Server deletion has finished. All registered devices have confirmed local removal."
  if (model.remaining > 0) return `Access revoked. Waiting for ${model.remaining} ${model.remaining === 1 ? "device" : "devices"} to confirm removal. Offline copies may remain accessible until Somna reconnects.`
  return "The account is being deleted. This may take a little while."
}

/**
 * The one thing that may remain on this phone about a deleted account: a
 * short receipt reference and how far the deletion has got. It names no
 * account and shows no content. Without a closure on this phone it shows nothing.
 */
export const CleanupNotice = Html.component({
  name: "CleanupNotice",
  model: NoticeModel,
  message: NoticeMessage,
  restore: false
}).make({
  init: () => ({ receipt: null, remaining: 0, complete: false, checking: true }),
  update: {
    Read: ($, { receipt, remaining, complete }) => $.evolve({ receipt, remaining, complete, checking: false }),
    ClickedRefresh: ($) => $.evolve({ checking: true }).run(ReadClosure.make()),
    ClickedDismiss: ($) => $.model.receipt && $.model.complete ? $.run(ForgetClosure.make({ receipt: $.model.receipt })) : $.model
  },
  subscriptions: () => [
    Subscription.make("read", Stream.make(NoticeMessage.ClickedRefresh())),
    Subscription.make("ack", Stream.fromEventListener(window, closureEvent).pipe(Stream.map(() => NoticeMessage.ClickedRefresh()))),
    Subscription.make("other-tab", Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
      Stream.filter(e => isClosureKey(e.key)), Stream.map(() => NoticeMessage.ClickedRefresh())))
  ],
  view: (h, model) => {
    if (model.receipt === null) return h.span.attr("hidden", "")
    return h.section.class("settings-group", "cleanup-notice").attr("role", "status").children(
      h.h2.class("settings-title").children("Account deletion"),
      h.p.class("settings-help").children(describe(model)),
      model.receipt !== null && h.p.class("settings-help").children(`Receipt ${model.receipt}`),
      model.checking
        ? h.p.class("settings-help").children("Checking the deletion status…")
        : Button(h, { size: "sm", variant: "quiet", onPress: NoticeMessage.ClickedRefresh() }).children("Check again"),
      model.complete && !model.checking && Button(h, { size: "sm", variant: "quiet", onPress: NoticeMessage.ClickedDismiss() }).children("Dismiss")
    )
  }
}).pipe(Component.provide(Layer.mergeAll(ReadClosure.layer, ForgetClosure.layer)))
