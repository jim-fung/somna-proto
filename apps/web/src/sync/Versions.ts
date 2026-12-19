import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Notice, Spinner } from "../../../../packages/ui/src/index.ts"
import { SyncRecord } from "../../../../packages/domain/src/sync.ts"
import { firstLine, paragraphs, parseDream } from "../domain/Dream.ts"
import * as Runtime from "./Runtime.ts"
import { formatWhen } from "./Shared.ts"
import { onReplicaChange } from "./Session.ts"

const History = UiSchema.TaggedEnum({
  Closed: {},
  Loading: {},
  Failed: {},
  Loaded: { records: Schema.Array(SyncRecord) }
})

const VersionsModel = Schema.Struct({ history: History })

export const VersionsMessage = UiSchema.TaggedEnum({
  ClickedToggle: {},
  ClickedRetry: {},
  Invalidated: {},
  Loaded: { records: Schema.Array(SyncRecord) },
  FailedLoad: {}
})

/** Reads one entry's history from the server journal: every version, and its tombstone if audio was removed. */
class LoadHistory extends Command.Service<LoadHistory>()("somna/sync/History", {
  args: { ownerId: Schema.String, id: Schema.String },
  success: VersionsMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id }) =>
      Effect.tryPromise(() => Runtime.history(ownerId, id)).pipe(
        Effect.match({
          onSuccess: (records) => VersionsMessage.Loaded({ records: [...records] }),
          onFailure: () => VersionsMessage.FailedLoad()
        })
      )
  }))
}

const whenOf = (record: SyncRecord): number => record.dream?.updatedAt ?? record.recording?.createdAt ?? 0

const labelOf = (record: SyncRecord): string => {
  if (record.dream !== null) {
    const { title, body } = parseDream(record.dream.text)
    return firstLine(body || title) || record.dream.tags.join(" · ") || "Untitled"
  }
  if (record.recording !== null) {
    const notes = record.recording.notes.split("\n").find((line) => line.trim() !== "")?.trim()
    return notes === undefined ? "Recording" : `Recording · ${notes}`
  }
  return record.wiped ? "Audio removed" : "Empty version"
}

/**
 * One entry's versions, read only when opened. Nothing is shown that the
 * server journal did not return.
 */
export const Versions = Html.component({
  name: "Versions",
  props: Schema.Struct({ ownerId: Schema.String, id: Schema.String }),
  model: VersionsModel,
  message: VersionsMessage,
  restore: false
}).make({
  init: () => ({ history: History.Closed() }),
  update: {
    ClickedToggle: ($) =>
      $.model.history._tag === "Closed"
        ? $.evolve({ history: History.Loading() }).run(LoadHistory.make({ ownerId: $.props.ownerId, id: $.props.id }))
        : $.evolve({ history: History.Closed() }),
    ClickedRetry: ($) => $.evolve({ history: History.Loading() }).run(LoadHistory.make({ ownerId: $.props.ownerId, id: $.props.id })),
    Invalidated: ($) => $.evolve({ history: History.Closed() }),
    Loaded: ($, { records }) => $.model.history._tag === "Loading" ? $.evolve({ history: History.Loaded({ records }) }) : $.model,
    FailedLoad: ($) => $.model.history._tag === "Loading" ? $.evolve({ history: History.Failed() }) : $.model
  },
  subscriptions: ({ props }) => [onReplicaChange(props.ownerId, props.id, VersionsMessage.Invalidated())],
  view: (h, model) => {
    const history = model.history
    const open = history._tag !== "Closed"
    const records = history._tag === "Loaded" ? [...history.records].sort((a, b) => b.version - a.version) : []
    return h.div.class("sy-versions").children(
      Button(h, { variant: "ghost", size: "sm", onPress: VersionsMessage.ClickedToggle() }).children(
        open ? "Hide version history" : "Version history"
      ),
      history._tag === "Loading" && h.p.class("settings-help").attr("role", "status").children(Spinner(h), "Loading history…"),
      history._tag === "Failed" && h.div.class("settings-row").children(
        Notice(h, { tone: "error", children: ["The history couldn't be loaded. Check your connection and try again."] }),
        Button(h, { variant: "tonal", size: "sm", onPress: VersionsMessage.ClickedRetry() }).children("Try again")
      ),
      history._tag === "Loaded" && records.length === 0 && h.p.class("settings-help").children("No history for this entry yet."),
      history._tag === "Loaded" && records.length > 0 && h.ol.class("sy-history").children(
        records.map((record) => {
          const when = whenOf(record)
          const tags = record.dream?.tags ?? record.recording?.tags ?? []
          return h.li.key(String(record.version)).children(
            h.details.class("sy-version").children(
              h.summary.class("sy-version-summary").children(
                h.span.class("sy-version-v").children(`Version ${record.version}`),
                when > 0 && h.span.class("sy-version-time").children(formatWhen(when)),
                h.span.class("sy-version-title").children(labelOf(record)),
                record.conflicts.length > 0 && h.span.class("sy-chip").children(
                  record.conflicts.length === 1 ? "1 alternative" : `${record.conflicts.length} alternatives`
                )
              ),
              h.div.class("sy-version-body").children(
                record.dream !== null && paragraphs(record.dream.text).length > 0 &&
                  h.div.class("reading-text").children(paragraphs(record.dream.text).map((part) => h.p.children(part))),
                record.recording !== null && record.recording.notes !== "" &&
                  h.p.class("settings-help").children(record.recording.notes),
                tags.length > 0 && h.div.class("sy-side-tags").children(tags.map((tag) => h.span.class("mn-tag").children(tag))),
                record.recording !== null && h.span.class("sy-chip").children(
                  record.ready ? "Audio verified" : "Audio not verified"
                ),
                record.wiped && h.span.class("sy-chip").children("Audio removed"),
                record.conflicts.map((alternative, index) =>
                  (alternative.dream || alternative.recording) && h.div.class("sy-side").children(
                    h.h4.class("sy-side-title").children(`Alternative ${index + 1} at this revision`),
                    h.p.class("sy-side-text").children(alternative.dream?.text ?? alternative.recording?.notes ?? ""),
                    h.div.class("sy-side-tags").children((alternative.dream?.tags ?? alternative.recording?.tags ?? [])
                      .map(tag => h.span.class("mn-tag").children(tag)))
                  ))
              )
            )
          )
        })
      )
    )
  }
}).pipe(Component.provide(LoadHistory.layer))
