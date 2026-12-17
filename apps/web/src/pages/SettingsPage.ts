import { LogOut, Smartphone } from "lucide"
import { Schema } from "effect"
import { Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, ChoiceGroup, Icon, Sheet, TagGroup, Theme } from "../../../../packages/ui/src/index.ts"
import { MAX_PINS } from "../domain/Dream.ts"
import { feelings } from "../domain/Tags.ts"
import { localStatus, ProbeJournal } from "../journal/Status.ts"
import { AppRoute } from "../routes.ts"
import { Access, AccessMessage, SessionState } from "../account/Access.ts"
import { Account } from "../account/Auth.ts"
import { OfflineStatus } from "../install/OfflineStatus.ts"
import { SyncPanel } from "../sync/Views.ts"
import { Retention } from "../privacy/Retention.ts"
import { Trash } from "../privacy/Trash.ts"
import { PreferencesMessage, PreferencesProvider, type ThemeOverride } from "../settings/Preferences.ts"

const SettingsMessage = UiSchema.TaggedEnum({
  PickedTheme: { value: Schema.String },
  ChangedStart: { start: Schema.String },
  ChangedUntil: { end: Schema.String },
  SavedHours: {},
  PickedPin: { value: Schema.Array(Schema.String) },
  ClickedSignOut: {},
  ConfirmedSignOut: {},
  CancelledSignOut: {}
})

const themes: ReadonlyArray<{ readonly value: ThemeOverride; readonly label: string }> = [
  { value: "auto", label: "Automatic" },
  { value: "midnight", label: "Midnight" },
  { value: "daylight", label: "Daylight" },
  { value: "indigo", label: "Indigo" }
]

const isClock = (value: string): boolean => /^\d{2}:\d{2}$/.test(value)

/**
 * Appearance, sleep hours, pinned tags and the account on this phone.
 * Sign-out asks first: entries are kept on the device and locked until the
 * next sign-in.
 */
export const SettingsPage = Html.component({
  name: "SettingsPage",
  props: Schema.Struct({
    ownerId: Schema.String,
    account: Schema.NullOr(Account),
    session: SessionState,
    theme: Theme
  }),
  model: Schema.Struct({
    start: Schema.NullOr(Schema.String),
    end: Schema.NullOr(Schema.String),
    confirmSignOut: Schema.Boolean,
    pinsFull: Schema.Boolean
  }),
  message: SettingsMessage,
  reads: { preferences: PreferencesProvider, access: Access },
  restore: false,
  queries: { ready: { query: ProbeJournal, args: ({ props }) => ({ ownerId: props.ownerId }) } }
}).make({
  init: () => ({ start: null, end: null, confirmSignOut: false, pinsFull: false }),
  update: {
    PickedTheme: ($, { value }) =>
      $.send(PreferencesProvider, PreferencesMessage.ChangedTheme({ override: value as ThemeOverride })),
    ChangedStart: ($, { start }) => $.evolve({ start }),
    ChangedUntil: ($, { end }) => $.evolve({ end }),
    SavedHours: ($) => {
      const start = $.model.start ?? $.reads.preferences.prefs.sleep.start
      const end = $.model.end ?? $.reads.preferences.prefs.sleep.end
      return start === end ? $.model : $.send(PreferencesProvider, PreferencesMessage.ChangedSleep({ sleep: { start, end } }))
    },
    // Four pins at most: a fifth press is refused and says so.
    PickedPin: ($, { value }) =>
      value.length > MAX_PINS
        ? $.evolve({ pinsFull: true })
        : $.evolve({ pinsFull: false }).send(PreferencesProvider, PreferencesMessage.ChangedPins({ pins: value })),
    ClickedSignOut: ($) => $.evolve({ confirmSignOut: true }),
    ConfirmedSignOut: ($) => $.set({ start: null, end: null, confirmSignOut: false, pinsFull: false }).send(
      Access,
      AccessMessage.RequestedSignOut()
    ),
    CancelledSignOut: ($) => $.evolve({ confirmSignOut: false })
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Settings")],
  view: (h, model) => {
    const prefs = h.reads.preferences.prefs
    const status = localStatus(h.props.session._tag, h.queries.ready)
    const start = model.start ?? prefs.sleep.start
    const end = model.end ?? prefs.sleep.end
    return h.div.class("page page-settings").children(
      h.header.class("page-head").children(h.h1.class("page-title").children("Settings")),
      h.div.class("page-body").children(
        h.section.class("settings-group").children(
          h.h2.class("settings-title").children("Appearance"),
          h.p.class("settings-help").children(
            "Automatic dims the screen to Midnight during your sleep hours and follows your system the rest of the time."
          ),
          ChoiceGroup(h, {
            key: "theme",
            value: prefs.theme,
            items: themes.map((theme) => ({ value: theme.value, label: theme.label })),
            label: "Appearance",
            onPicked: (value) => SettingsMessage.PickedTheme({ value })
          })
        ),
        h.section.class("settings-group").children(
          h.h2.class("settings-title").children("Sleep hours"),
          h.p.class("settings-help").children(
            "Between these hours Somna opens dim, on Capture, and keeps the screen quiet."
          ),
          h.div.class("settings-pair").children(
            h.label.class("mn-field").children(
              h.span.class("mn-label").children("From"),
              h.input.class("mn-input").attrs({ type: "time", value: start }).on("input", ({ value }) =>
                SettingsMessage.ChangedStart({ start: value })
              )
            ),
            h.label.class("mn-field").children(
              h.span.class("mn-label").children("Until"),
              h.input.class("mn-input").attrs({ type: "time", value: end }).on("input", ({ value }) =>
                SettingsMessage.ChangedUntil({ end: value })
              )
            )
          ),
          (model.start !== null || model.end !== null) &&
            h.div.class("settings-row").children(
              start === end || !isClock(start) || !isClock(end)
                ? h.p.class("mn-notice mn-notice-error").attr("role", "alert").children("Choose two different times.")
                : Button(h, { variant: "tonal", onPress: SettingsMessage.SavedHours() }).children("Save hours")
            )
        ),
        h.section.class("settings-group").children(
          h.h2.class("settings-title").children("Pinned tags"),
          h.p.class("settings-help").children("Four feelings stay one tap away at night."),
          TagGroup(h, {
            key: "pins",
            value: prefs.pins,
            items: feelings,
            label: "Pinned tags",
            onToggle: (value) => SettingsMessage.PickedPin({ value })
          }),
          model.pinsFull && h.p.class("mn-notice mn-notice-error").attr("role", "alert").children("Four pins at most. Untag one first.")
        ),
        h.section.class("settings-group").children(
          h.h2.class("settings-title").children("This phone"),
          h.p.class("status-row", status.offline && "is-offline").children(h.span.class("dot"), status.text),
          h.p.class("settings-help").children(
            "Dreams and kept recordings sync to your account. Clearing site data can erase local drafts and changes that haven’t synced."
          ),
          h.a.class("mn-btn mn-btn-ghost mn-btn-md").attr("href", AppRoute.Help.href()).children(Icon(h, Smartphone), "Install help")
        ),
        SyncPanel(h, { key: "sync", props: { ownerId: h.props.ownerId } }),
        OfflineStatus(h, {}),
        Retention(h, { key: "retention", props: { ownerId: h.props.ownerId } }),
        Trash(h, { key: "trash", props: { ownerId: h.props.ownerId } }),
        h.section.class("settings-group").children(
          h.h2.class("settings-title").children("Account"),
          h.props.account === null
            ? h.p.class("settings-help").children("No signed-in session on this phone. Your entries stay available here.")
            : h.p.class("settings-account").children(
                h.span.class("settings-account-email").children(h.props.account.email)
              ),
          Button(h, { variant: "danger", onPress: SettingsMessage.ClickedSignOut() }).children(Icon(h, LogOut), "Sign out")
        ),
        Sheet(h, {
          open: model.confirmSignOut,
          title: "Sign out of this phone?",
          description: "Your saved entries will stay in this browser. Sign back in with the same account to reopen them. You’ll need a connection to sign in.",
          onRequestClose: () => SettingsMessage.CancelledSignOut(),
          children: [
            h.div.class("composer-actions").children(
              Button(h, { variant: "tonal", class: "mn-wide", onPress: SettingsMessage.CancelledSignOut() }).children("Stay signed in"),
              Button(h, { variant: "danger", class: "mn-wide", onPress: SettingsMessage.ConfirmedSignOut() }).children("Sign out and lock")
            )
          ]
        })
      )
    )
  }
})
