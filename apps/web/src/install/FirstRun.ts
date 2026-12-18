import { Effect, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/index.ts"
import { AppRoute } from "../routes.ts"
import { PreferencesMessage, PreferencesProvider } from "../settings/Preferences.ts"
import { isHomeScreen, OfflineStatus } from "./OfflineStatus.ts"

// A tab and a home-screen install can have different storage. Show each
// account the appropriate readiness check once in each environment.
const guideKey = (ownerId: string) =>
  "somna.guide.v1:" + ownerId + (isHomeScreen() ? ":installed" : ":tab")

class SaveGuide extends Command.Service<SaveGuide>()("somna/install/SaveGuide", {
  args: { ownerId: Schema.String }
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) => Effect.sync(() => {
    try {
      localStorage.setItem(guideKey(ownerId), "done")
    } catch { /* The guide remains dismissed for this visit. */ }
  })))
}

const FirstRunModel = Schema.Struct({
  start: Schema.NullOr(Schema.String),
  end: Schema.NullOr(Schema.String),
  dismissed: Schema.Boolean,
  saved: Schema.Boolean
})

const FirstRunMessage = UiSchema.TaggedEnum({
  ShowGuide: {},
  ChangedStart: { start: Schema.String },
  ChangedUntil: { end: Schema.String },
  SavedHours: {},
  Dismissed: {}
})

const isClock = (value: string): boolean => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)

export const FirstRun = Html.component({
  name: "FirstRun",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: FirstRunModel,
  message: FirstRunMessage,
  reads: { preferences: PreferencesProvider },
  restore: false
}).make({
  init: () => ({ start: null, end: null, dismissed: true, saved: false }),
  subscriptions: ({ props }) => [Subscription.make("guide", Stream.suspend(() => {
    try {
      if (localStorage.getItem(guideKey(props.ownerId)) === "done") return Stream.empty
    } catch { /* Still offer the storage check. */ }
    return Stream.make(FirstRunMessage.ShowGuide())
  }))],
  update: {
    ShowGuide: ($) => $.evolve({ dismissed: false }),
    ChangedStart: ($, { start }) => $.evolve({ start, saved: false }),
    ChangedUntil: ($, { end }) => $.evolve({ end, saved: false }),
    SavedHours: ($) => {
      const start = $.model.start ?? $.reads.preferences.prefs.sleep.start
      const end = $.model.end ?? $.reads.preferences.prefs.sleep.end
      if (!isClock(start) || !isClock(end) || start === end) return $.model
      return $.evolve({ start: null, end: null, saved: true }).send(PreferencesProvider, PreferencesMessage.ChangedSleep({ sleep: { start, end } }))
    },
    Dismissed: ($) => $.evolve({ dismissed: true }).run(SaveGuide.make({ ownerId: $.props.ownerId }))
  },
  view: (h, model) => {
    if (model.dismissed || !h.reads.preferences.loaded) return h.span.attr("hidden", "")
    const start = model.start ?? h.reads.preferences.prefs.sleep.start
    const end = model.end ?? h.reads.preferences.prefs.sleep.end
    return h.section.class("first-run").attr("aria-label", "Set up this device").children(
      h.header.class("page-head").children(
        h.h2.class("settings-title").children("First night on this phone"),
        h.p.class("settings-help").children("You can check these settings later.")
      ),
      h.div.class("page-body").children(
        h.a.class("mn-btn mn-btn-primary mn-btn-md first-run-capture").attr("href", AppRoute.Capture.href())
          .children("Capture a dream now"),
        h.section.class("settings-group").children(
          h.h3.class("settings-title").children("Sleep hours"),
          h.p.class("settings-help").children(
            "Somna opens on Capture during these local hours and dims in Automatic mode. This only affects this device."
          ),
          h.div.class("settings-pair").children(
            h.label.class("mn-field").children(
              h.span.class("mn-label").children("From"),
              h.input.class("mn-input").attr("type", "time").value(start).on("input", ({ value }) =>
                FirstRunMessage.ChangedStart({ start: value })
              )
            ),
            h.label.class("mn-field").children(
              h.span.class("mn-label").children("Until"),
              h.input.class("mn-input").attr("type", "time").value(end).on("input", ({ value }) =>
                FirstRunMessage.ChangedUntil({ end: value })
              )
            )
          ),
          model.saved && h.p.class("settings-help").attr("role", "status").children("Sleep hours updated on this device."),
          (model.start !== null || model.end !== null) &&
            h.div.class("settings-row").children(
              start === end || !isClock(start) || !isClock(end)
                ? h.p.class("mn-notice mn-notice-error").attr("role", "alert").children("Choose two different times.")
                : Button(h, { variant: "tonal", onPress: FirstRunMessage.SavedHours() }).children("Save hours")
            )
        ),
        OfflineStatus(h, { props: { ownerId: h.props.ownerId } }),
        Button(h, { variant: "quiet", size: "sm", onPress: FirstRunMessage.Dismissed() }).children(model.start !== null || model.end !== null ? "Continue without saving hours" : "Done for now")
      )
    )
  }
}).pipe(Component.provide(SaveGuide.layer))
