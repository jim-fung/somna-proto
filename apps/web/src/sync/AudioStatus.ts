import { Layer, Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { Player } from "../review/Recordings.ts"
import { SyncStatus } from "../../../../packages/domain/src/sync.ts"
import { describeMedia, DownloadMedia, EvictMedia, formatBytes, formatWhen, syncStates } from "./Shared.ts"

const AudioStatusModel = Schema.Struct({ status: Schema.NullOr(SyncStatus), listening: Schema.Boolean })

export const AudioStatusMessage = UiSchema.TaggedEnum({
  Changed: { state: SyncStatus },
  ClickedDownload: {},
  ToggleListen: {},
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
  init: () => ({ status: null, listening: false }),
  update: {
    Changed: ($, { state }) => $.evolve({
      status: state,
      listening: $.model.listening && state.phase !== "auth" && state.phase !== "offline" &&
        state.media.some(item => item.id === $.props.id && item.ready && !item.local && !item.expired)
    }),
    ToggleListen: ($) => $.evolve({ listening: !$.model.listening }),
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
    const canListen = item.ready && !item.local && !item.expired && status?.phase !== "auth" && status?.phase !== "offline"
    return h.div.class("sy-audio").attr("role", "status").children(
      h.p.class("status-row", view.tone !== "ok" && "is-offline").children(h.span.class("dot"), view.text),
      h.p.class("settings-help").children(`${formatWhen(item.createdAt)} · ${formatBytes(item.bytes)}`),
      !item.local && !item.ready && !item.expired && h.p.class("settings-help").children(
        "Open Somna on the recording device to finish uploading. If that device is lost, add notes or tags and choose Review & Wipe to keep them and permanently remove any audio."
      ),
      h.p.class("settings-help").children("Audio sync supports up to 96 MiB. Voice tools accept up to 24 MiB and 10 minutes."),
      canListen && model.listening && Player(h, { key: item.id, props: { ownerId: h.props.ownerId, id: item.id, transient: true } }),
      (view.canDownload || view.canRemove || canListen) && h.div.class("sy-media-actions").children(
        canListen && Button(h, { variant: "tonal", size: "sm", onPress: AudioStatusMessage.ToggleListen() })
          .children(model.listening ? "Stop listening" : "Listen without saving"),
        view.canDownload && Button(h, { variant: "tonal", size: "sm", onPress: AudioStatusMessage.ClickedDownload() }).children(item.received === undefined ? "Download to this phone" : "Resume download"),
        view.canRemove && Button(h, { variant: "quiet", size: "sm", onPress: AudioStatusMessage.ClickedRemoveCopy() }).children("Remove this copy")
      ),
      view.canRemove && h.p.class("settings-help").children(
        "Removing this copy keeps the original. You can download it again whenever you like."
      )
    )
  }
}).pipe(Component.provide(Layer.mergeAll(DownloadMedia.layer, EvictMedia.layer)))
