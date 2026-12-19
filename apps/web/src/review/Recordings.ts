import { Labels } from "../tags/Labels.ts"
import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Component, Head, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ArrowLeft, ChevronRight, Mic, AudioLines } from "lucide"
import { voice } from "../../../../packages/database/browser/voice.ts"
import { VoiceItem } from "../../../../packages/domain/src/voice.ts"
import { Button, Icon, Notice, Spinner, Theme } from "../../../../packages/ui/src/index.ts"
import { formatStamp } from "../domain/Dream.ts"
import { transport } from "../sync/Transport.ts"
import { onReplicaChange } from "../sync/Session.ts"
import { syncStates } from "../sync/Shared.ts"
import { MediaState } from "../../../../packages/domain/src/sync.ts"
import { AppRoute } from "../routes.ts"
import { QueueView } from "./QueueView.ts"

export function duration(ms: number) {
  const total = Math.floor(ms / 1000)
  return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0")
}

export function recordingLength(item: VoiceItem) {
  if (!item.playableMs) return `${duration(item.durationMs)} elapsed · Playable length unverified`
  return item.interrupted
    ? `${duration(item.playableMs)} playable of ${duration(item.durationMs)} elapsed`
    : duration(item.playableMs)
}

const ListMessage = UiSchema.TaggedEnum({
  Media: { media: Schema.Array(MediaState) },
  Read: { items: Schema.Array(VoiceItem) }, Failed: {}, Retry: {}
})

/** Read fresh on mount, including after an interruption or a return from review. */
export const Recordings = Html.component({
  name: "Recordings",
  props: Schema.Struct({ ownerId: Schema.String, compact: Schema.Boolean, theme: Theme }),
  model: Schema.Struct({
    rows: Schema.NullOr(Schema.Array(VoiceItem)), failed: Schema.Boolean, attempt: Schema.Number, media: Schema.Array(MediaState)
  }),
  message: ListMessage,
  restore: false
}).make({
  init: () => ({ rows: null, failed: false, attempt: 0, media: [] }),
  update: {
    Media: ($, { media }) => $.evolve({ media }),
    Read: ($, { items }) => $.evolve({ rows: items, failed: false }),
    Failed: ($) => $.evolve({ failed: true }),
    Retry: ($) => $.evolve({ attempt: (n) => n + 1, failed: false })
  },
  subscriptions: ({ props, model }) => [
    syncStates(props.ownerId, ({ media }) => ListMessage.Media({ media })),
    onReplicaChange(props.ownerId, null, ListMessage.Retry()),
    Subscription.make("recordings", [props.ownerId, model.attempt] as const, ([ownerId]) =>
      Stream.fromEffect(Effect.tryPromise(() => voice.list(ownerId)).pipe(Effect.match({
        onFailure: () => ListMessage.Failed(),
        onSuccess: (items) => ListMessage.Read({ items })
      }))))
  ],
  head: ({ props }) => props.compact ? [] : [Head.title(props.theme === "midnight" ? "Somna" : "Awaiting review")],
  view: (h, model) => {
    const rows = model.rows
    const drafts = rows?.filter((row) => row.state === "draft") ?? []
    const kept = rows?.filter((row) => row.state === "kept") ?? []
    const availability = (item: VoiceItem) => {
      if (item.state === "draft") return item.interrupted ? "Interrupted · Local draft" : "Local draft"
      const state = model.media.find((m) => m.id === item.id)
      if (state?.expired) return state.original && state.local ? "Original here · Cloud copy expired" : "Cloud audio expired"
      if (!state?.ready) return item.chunks ? "On this device · Audio pending" : "Audio pending"
      return state.local ? "Available offline" : "Available to download"
    }
    const list = (title: string, items: ReadonlyArray<VoiceItem>) => items.length > 0 &&
      h.section.class("vr-section").children(
        h.h2.class("vr-label").children(title, " · ", String(items.length)),
        items.map((item) =>
          h.a.class("vr-row").key(item.id).attr("href", AppRoute.Review.href({ params: { id: item.id } })).children(
            Icon(h, AudioLines),
            h.div.children(
              h.strong.children(formatStamp(item.createdAt)),
              h.span.children(item.bytes === 0 ? "No audio stored" :
                recordingLength(item) + " · " + availability(item)),
              item.tags.length > 0 && Labels(h, { key: item.id, props: { ownerId: h.props.ownerId, tags: item.tags, compact: true } })
            ),
            Icon(h, ChevronRight)
          )
        )
      )
    const content = model.failed
      ? Notice(h, { tone: "error", children: [
          "Recordings couldn't be read.",
          h.button.class("quiet-link").on("click", ListMessage.Retry()).children("Try again")
        ] })
      : rows === null
      ? (h.props.compact ? null : h.p.class("status-row").children(Spinner(h), "Reading recordings…"))
      : h.props.compact
      ? rows.length > 0 && h.a.class("vr-row vr-summary").attr("href", AppRoute.ReviewQueue.href()).children(
          Icon(h, Mic), h.div.children(
            h.strong.children("Awaiting review · " + rows.length),
            drafts.length > 0 && h.span.children(drafts.length + (drafts.length === 1 ? " local draft" : " local drafts") +
              (kept.length ? " · " + kept.length + " saved" : ""))
          ), Icon(h, ChevronRight))
      : rows.length === 0
      ? h.div.class("empty").children(
          h.h2.class("empty-title").children("All caught up"),
          h.p.class("empty-text").children("Your drafts and saved recordings will appear here."),
          h.a.class("mn-btn mn-btn-tonal").attr("href", AppRoute.Capture.href()).children("Capture a dream"))
      : h.div.class("vr-stack").children(list("Drafts", drafts), list("Saved recordings", kept))
    const requests = QueueView(h, { key: "requests", props: { owner: h.props.ownerId } })
    return h.props.compact ? h.div.class("vr-compact").children(content, requests) :
      h.div.class("page").children(
        h.header.class("page-head").children(
          h.a.class("back-link").attr("href", AppRoute.Logbook.href()).children(Icon(h, ArrowLeft), "Logbook"),
          h.h1.class("page-title").children("Awaiting review"),
          h.p.class("vr-note").children("Drafts stay here. Kept recordings sync until review, discard or cloud expiry. The recording device keeps the original until review or discard.")
        ),
        h.div.class("page-body").children(content, requests)
      )
  }
})

const Playback = UiSchema.TaggedEnum({
  Ready: { url: Schema.String }, Failed: {},
  Progress: { at: Schema.Number, length: Schema.Number }, Seek: { seconds: Schema.Number }
})

class SeekAudio extends Command.Service<SeekAudio>()("somna/review/Seek", {
  args: { url: Schema.String, seconds: Schema.Number }
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ url, seconds }) => Effect.sync(() => {
    const player = Array.from(document.querySelectorAll("audio")).find(a => a.currentSrc === url)
    if (player && Number.isFinite(player.duration)) {
      player.currentTime = Math.max(0, Math.min(player.duration, player.currentTime + seconds))
    }
  })))
}

// Chrome can omit the WebM duration when recording to chunks. Asking the paused
// player to seek beyond the end makes it find the final timestamp. No autoplay.
function playbackSource(blob: Blob, progress: (at: number, length: number) => void) {
  const url = URL.createObjectURL(blob)
  const events = new AbortController()
  let last = -1
  const report = (event: Event) => {
    const player = event.target
    if (!(player instanceof HTMLAudioElement) || player.currentSrc !== url ||
      !Number.isFinite(player.duration) || player.currentTime > player.duration) return
    const at = Math.floor(player.currentTime)
    if (last !== at || event.type === "durationchange") {
      last = at
      progress(at, player.duration)
    }
  }
  for (const type of ["durationchange", "loadedmetadata", "timeupdate", "seeked"]) {
    document.addEventListener(type, report, { capture: true, signal: events.signal })
  }
  const metadata = (event: Event) => {
    const audio = event.target
    if (!(audio instanceof HTMLAudioElement) || audio.currentSrc !== url ||
        audio.duration !== Infinity || !audio.paused || audio.currentTime !== 0) return
    audio.addEventListener("durationchange", () => {
      if (audio.paused && Number.isFinite(audio.duration)) audio.currentTime = 0
    }, { once: true, signal: events.signal })
    audio.currentTime = 1e9
  }
  if (blob.type.startsWith("audio/webm")) {
    document.addEventListener("loadedmetadata", metadata, { capture: true, signal: events.signal })
  }
  return { url, close: () => {
    events.abort()
    for (const player of document.querySelectorAll("audio")) {
      if (player.src === url) {
        player.pause()
        player.removeAttribute("src")
        player.load()
      }
    }
    URL.revokeObjectURL(url)
  } }
}

/** The URL lives for exactly one mounted player. No audio bytes go into UI state or history. */
export const Player = Html.component({
  name: "ReviewPlayer",
  props: Schema.Struct({ ownerId: Schema.String, id: Schema.String, transient: Schema.optionalKey(Schema.Boolean) }),
  model: Schema.Struct({ url: Schema.NullOr(Schema.String), failed: Schema.Boolean, at: Schema.Number, length: Schema.Number }),
  message: Playback,
  restore: false
}).make({
  init: () => ({ url: null, failed: false, at: 0, length: 0 }),
  update: {
    Progress: ($, { at, length }) => $.evolve({ at, length }),
    Seek: ($, { seconds }) => $.model.url ? $.run(SeekAudio.make({ url: $.model.url, seconds })) : $.model,
    Ready: ($, { url }) => $.evolve({ url }),
    Failed: ($) => $.evolve({ failed: true, url: null })
  },
  subscriptions: ({ props, model }) => [
    !model.failed && Subscription.make("playback", [props.ownerId, props.id, !!props.transient] as const, ([ownerId, id, transient]) =>
      Stream.callback<typeof Playback.Type>(Effect.fnUntraced(function*(queue) {
        const blob = yield* Effect.tryPromise(async (signal) => {
          if (!transient) return voice.audio(ownerId, id)
          const item = await voice.get(ownerId, id)
          if (item?.state !== "kept" || item.chunks) return null
          return transport(ownerId, signal).listen(id, item.bytes, item.mime)
        }).pipe(Effect.orElseSucceed(() => null))
        if (blob === null || !blob.size) {
          Queue.offerUnsafe(queue, Playback.Failed())
          return
        }
        const { url } = yield* Effect.acquireRelease(
          Effect.sync(() => playbackSource(blob, (at, length) => Queue.offerUnsafe(queue, Playback.Progress({ at, length })))),
          (source) => Effect.sync(source.close)
        )
        Queue.offerUnsafe(queue, Playback.Ready({ url }))
        yield* Effect.never
      })))
  ],
  view: (h, model) => model.failed
    ? h.p.class("vr-note").attr("role", "alert").children("This recording could not be played here. You can still keep notes and tags.")
    : model.url === null
    ? h.p.class("status-row").children(Spinner(h), "Opening audio…")
    : h.div.class("vr-player").children(
      h.audio.class("vr-audio").attrs({
        src: model.url, controls: "", preload: "metadata", controlslist: "nodownload", "aria-label": "Play this recording"
      }).on("error", Playback.Failed()),
      model.length > 0 && h.div.class("vr-seek").children(
        Button(h, { size: "sm", onPress: Playback.Seek({ seconds: -10 }) }).children("Back 10 s"),
        h.span.attrs({ role: "timer", "aria-live": "off" }).children(
          duration(model.at * 1000), " of ", duration(model.length * 1000)),
        Button(h, { size: "sm", onPress: Playback.Seek({ seconds: 10 }) }).children("Forward 10 s")
      )
    )
}).pipe(Component.provide(SeekAudio.layer))
