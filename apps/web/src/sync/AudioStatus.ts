import { Effect, Layer, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { SyncStatus } from "../../../../packages/domain/src/sync.ts"
import { describeMedia, DownloadMedia, EvictMedia, formatBytes, formatWhen, syncStates } from "./Shared.ts"

const AudioStatusModel = Schema.Struct({ status: Schema.NullOr(SyncStatus) })

export const AudioStatusMessage = UiSchema.TaggedEnum({
  Changed: { state: SyncStatus },
  ClickedDownload: {},
  ClickedRemoveCopy: {}
})

/**
 * One recording's audio as far as this phone knows: whether a copy is here,
 * whether it is moving, and the two things that can be done about it. A
 * copy can be removed; the original is never touched from here.
 */
export const AudioStatus = Html.component({
  name: "AudioStatus",
  props: Schema.Struct({ ownerId: Schema.String, id: Schema.String }),
  model: AudioStatusModel,
  message: AudioStatusMessage,
  restore: false
}).make({
  init: () => ({ status: null }),
  update: {
    Changed: ($, { state }) => $.evolve({ status: state }),
    ClickedDownload: ($) => $.run(DownloadMedia.make({ ownerId: $.props.ownerId, id: $.props.id })),
    ClickedRemoveCopy: ($) => $.run(EvictMedia.make({ ownerId: $.props.ownerId, id: $.props.id }))
  },
  subscriptions: ({ props }) => [syncStates(props.ownerId, (state) => AudioStatusMessage.Changed({ state }))],
  view: (h, model) => {
    const status = model.status
    const item = status === null ? null : (status.media.find((media) => media.id === h.props.id) ?? null)
    const text = status === null
      ? "Checking this recording's audio…"
      : "Checking audio availability…"
    if (item === null) {
      return h.div.class("sy-audio").attr("role", "status").children(
        h.p.class("status-row is-offline").children(h.span.class("dot"), text)
      )
    }
    const view = describeMedia(item, status?.transferring ?? "")
    return h.div.class("sy-audio").attr("role", "status").children(
      h.p.class("status-row", view.tone !== "ok" && "is-offline").children(h.span.class("dot"), view.text),
      h.p.class("settings-help").children(`${formatWhen(item.createdAt)} · ${formatBytes(item.bytes)}`),
      (view.canDownload || view.canRemove) && h.div.class("sy-media-actions").children(
        view.canDownload && Button(h, { variant: "tonal", size: "sm", onPress: AudioStatusMessage.ClickedDownload() }).children("Download to this phone"),
        view.canRemove && Button(h, { variant: "quiet", size: "sm", onPress: AudioStatusMessage.ClickedRemoveCopy() }).children("Remove this copy")
      ),
      view.canRemove && h.p.class("settings-help").children(
        "Removing this copy keeps the original. You can download it again whenever you like."
      )
    )
  }
}).pipe(Component.provide(Layer.mergeAll(DownloadMedia.layer, EvictMedia.layer)))
