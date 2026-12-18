import { Labels } from "../tags/Labels.ts"
import { Effect, Layer, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Notice, Sheet, Spinner } from "../../../../packages/ui/src/index.ts"
import { TrashItem, type TrashItem as Item } from "../../../../packages/domain/src/retention.ts"
import { onReplicaChange } from "../sync/Session.ts"
import { actOnTrash, loadTrash, localStamp, previewText } from "./Shared.ts"

const TrashModel = Schema.Struct({
  /** Null while reading, so an unanswered list is never drawn as empty. */
  items: Schema.NullOr(Schema.Array(TrashItem)),
  busy: Schema.NullOr(Schema.String),
  confirm: Schema.NullOr(TrashItem),
  failed: Schema.NullOr(Schema.Literals(["load", "restore", "purge"])),
  notice: Schema.NullOr(Schema.String),
  noticeId: Schema.NullOr(Schema.String),
  attempt: Schema.Number
})

export const TrashMessage = UiSchema.TaggedEnum({
  Loaded: { items: Schema.Array(TrashItem) },
  LoadFailed: {},
  Refreshed: {},
  ClickedRetryLoad: {},
  ClickedRestore: { item: TrashItem },
  ClickedPurge: { item: TrashItem },
  ConfirmedPurge: {},
  CancelledPurge: {},
  Acted: { restored: Schema.Boolean },
  Failed: { action: Schema.Literals(["restore", "purge"]) }
})

/** Restores or permanently deletes under the item's exact current trash event. */
class TrashChange extends Command.Service<TrashChange>()("somna/privacy/Trash", {
  args: { ownerId: Schema.String, id: Schema.String, eventId: Schema.String, restored: Schema.Boolean },
  success: TrashMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id, eventId, restored }) =>
      actOnTrash(ownerId, id, { kind: restored ? "restore" : "purge", eventId, at: Date.now() }).pipe(
        Effect.match({
          onSuccess: () => TrashMessage.Acted({ restored }),
          onFailure: () => TrashMessage.Failed({ action: restored ? "restore" : "purge" })
        })
      )
  }))
}

const row = (h: Html.H<typeof TrashMessage.Type>, model: typeof TrashModel.Type, item: Item, ownerId: string) => {
  const working = model.busy === item.id
  return h.li.key(item.id).class("pv-item").children(
    h.p.class("pv-meta").children(
      `Deleted ${localStamp(item.trash.deletedAt)} · removed permanently ${localStamp(item.trash.purgeAt)}`
    ),
    item.text.trim() !== "" && h.p.class("pv-text").children(previewText(item.text)),
    item.tags.length > 0 && Labels(h, { key: "tag-labels", props: { ownerId: ownerId, tags: item.tags } }),
    h.div.class("pv-actions").children(
      Button(h, {
        variant: "tonal",
        size: "sm",
        disabled: model.busy !== null,
        onPress: TrashMessage.ClickedRestore({ item })
      }).children(working ? "Updating…" : "Restore"),
      Button(h, {
        variant: "danger",
        size: "sm",
        disabled: model.busy !== null,
        onPress: TrashMessage.ClickedPurge({ item })
      }).children("Delete permanently")
    )
  )
}

/**
 * Recently Deleted: dreams removed from the journal, kept for a while, each
 * with the moment it goes for good. Restoring and permanent deletion are
 * both explicit, and deletion asks first.
 */
export const Trash = Html.component({
  name: "Trash",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: TrashModel,
  message: TrashMessage,
  restore: false
}).make({
  init: () => ({ items: null, busy: null, confirm: null, failed: null, notice: null, noticeId: null, attempt: 0 }),
  update: {
    Loaded: ($, { items }) => ({
      ...$.model, items, failed: null,
      notice: items.some(item => item.id === $.model.noticeId)
        ? "This dream changed on another device. Review its current deletion date below."
        : $.model.notice,
      confirm: items.find(item => item.id === $.model.confirm?.id &&
        item.trash.eventId === $.model.confirm.trash.eventId) ?? null
    }),
    LoadFailed: ($) => ({ ...$.model, failed: "load" }),
    Refreshed: ($) => $.evolve({ attempt: (attempt) => attempt + 1 }),
    ClickedRetryLoad: ($) => ({ ...$.model, failed: null, attempt: $.model.attempt + 1 }),
    ClickedRestore: ($, { item }) =>
      $.model.busy !== null || $.model.items === null
        ? $.model
        : $.evolve({ busy: item.id, failed: null, notice: null }).run(
            TrashChange.make({ ownerId: $.props.ownerId, id: item.id, eventId: item.trash.eventId, restored: true })
          ),
    ClickedPurge: ($, { item }) => ($.model.busy === null && $.model.items !== null ? $.evolve({ confirm: item }) : $.model),
    ConfirmedPurge: ($) => {
      const item = $.model.confirm
      if (item === null || $.model.busy !== null) return $.model
      return $.evolve({ confirm: null, busy: item.id, failed: null, notice: null }).run(
        TrashChange.make({ ownerId: $.props.ownerId, id: item.id, eventId: item.trash.eventId, restored: false })
      )
    },
    CancelledPurge: ($) => $.evolve({ confirm: null }),
    // The list is read again from the journal rather than edited by hand.
    Acted: ($, { restored }) => ({
      ...$.model,
      noticeId: $.model.busy,
      busy: null,
      notice: restored
        ? "Restored on this device. Other devices update after sync."
        : "Deleted on this device. Sync applies this request only if the same deletion is still current.",
      attempt: $.model.attempt + 1
    }),
    Failed: ($, { action }) => ({ ...$.model, busy: null, failed: action })
  },
  subscriptions: ({ props, model }) => [
    Subscription.make("privacy-trash", [props.ownerId, model.attempt] as const, ([owner]) =>
      Stream.fromEffect(
        loadTrash(owner).pipe(
          Effect.match({
            onFailure: () => TrashMessage.LoadFailed(),
            onSuccess: (items) => TrashMessage.Loaded({ items: [...items] })
          })
        )
      )),
    onReplicaChange(props.ownerId, null, TrashMessage.Refreshed())
  ],
  view: (h, model) => {
    const items = model.items
    const confirm = model.confirm
    return h.section.class("settings-group", "pv-trash").attr("aria-live", "polite").children(
      h.h2.class("settings-title").children("Recently Deleted"),
      h.p.class("settings-help").children(
        "You have 30 days to restore a dream with its tags and history. Expired suggestions stay expired. Sync before the deadline to restore across devices."
      ),
      items === null && model.failed !== "load" &&
        h.p.class("settings-help").attr("role", "status").children(Spinner(h), "Reading Recently Deleted…"),
      model.failed === "load" && h.div.class("pv-actions").children(
        Notice(h, { tone: "error", children: ["Couldn't read Recently Deleted on this device."] }),
        Button(h, { variant: "tonal", size: "sm", onPress: TrashMessage.ClickedRetryLoad() }).children("Try again")
      ),
      model.notice !== null && h.p.class("status-row").attr("role", "status").children(h.span.class("dot"), model.notice),
      items !== null && items.length === 0 && h.p.class("settings-help").children("Nothing in Recently Deleted."),
      items !== null && items.length > 0 && h.ul.class("pv-list").attr("aria-label", "Recently deleted dreams").children(
        items.map((item) => row(h, model, item, h.props.ownerId))
      ),
      model.failed === "restore" && Notice(h, {
        tone: "error",
        children: ["Couldn't restore this dream. Check the list and try again."]
      }),
      model.failed === "purge" && Notice(h, {
        tone: "error",
        children: ["Couldn't delete this dream permanently. Check the list and try again."]
      }),
      Sheet(h, {
        open: confirm !== null,
        title: "Permanently delete this dream?",
        description: "This can’t be undone. It removes the dream, tags and history here. The server and other devices remove them when they sync.",
        onRequestClose: () => TrashMessage.CancelledPurge(),
        children: [
          confirm !== null && confirm.text.trim() !== "" && h.p.class("pv-text").children(previewText(confirm.text, 200)),
          h.div.class("composer-actions").children(
            Button(h, { variant: "tonal", class: "mn-wide", onPress: TrashMessage.CancelledPurge() }).children("Keep for now"),
            Button(h, { variant: "danger", class: "mn-wide", onPress: TrashMessage.ConfirmedPurge() }).children("Delete permanently")
          )
        ]
      })
    )
  }
}).pipe(Component.provide(TrashChange.layer))
