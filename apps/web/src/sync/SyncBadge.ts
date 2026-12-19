import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { SyncStatus } from "../../../../packages/domain/src/sync.ts"
import { AppRoute } from "../routes.ts"
import { describePhase, RetrySync, syncStates } from "./Shared.ts"

const SyncBadgeModel = Schema.Struct({ status: Schema.NullOr(SyncStatus) })

export const SyncBadgeMessage = UiSchema.TaggedEnum({
  Changed: { state: SyncStatus },
  ClickedRetry: {}
})

/**
 * One quiet line for the Logbook: where sync stands, what is waiting, and
 * what needs a decision. It never says more than the runtime reported.
 */
export const SyncBadge = Html.component({
  name: "SyncBadge",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: SyncBadgeModel,
  message: SyncBadgeMessage,
  restore: false
}).make({
  init: () => ({ status: null }),
  update: {
    Changed: ($, { state }) => $.evolve({ status: state }),
    ClickedRetry: ($) => $.run(RetrySync.make({ ownerId: $.props.ownerId }))
  },
  subscriptions: ({ props }) => [syncStates(props.ownerId, (state) => SyncBadgeMessage.Changed({ state }))],
  view: (h, model) => {
    const status = model.status
    const phase = status === null ? { tone: "wait" as const, text: "Checking sync…" } : describePhase(status)
    const conflicts = status?.conflicts.length ?? 0
    return h.p.class("status-row", "sy-badge", phase.tone !== "ok" && "is-offline").attr("role", "status").children(
      h.span.class("dot"),
      h.span.class("sy-badge-text").children(phase.text),
      status?.phase === "auth" && h.a.class("sy-badge-link").attr("href", AppRoute.SignIn.href()).children("Sign in"),
      status?.phase === "failed" &&
        Button(h, { variant: "quiet", size: "sm", onPress: SyncBadgeMessage.ClickedRetry() }).children("Retry"),
      conflicts > 0 &&
        h.a.class("sy-badge-link").attr("href", AppRoute.Settings.href()).children(
          conflicts === 1 ? "1 change to review" : `${conflicts} changes to review`
        )
    )
  }
}).pipe(Component.provide(RetrySync.layer))
