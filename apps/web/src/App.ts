import { BookOpen, ChartNoAxesColumn, MoonStar, Pencil, Settings } from "lucide"
import { TrainerPage } from "./pages/TrainerPage.ts"
import { Cues } from "./trainer/Timing.ts"
import { ListTraining, SaveTraining } from "./trainer/Data.ts"
import { Effect, Schedule, Schema, Stream } from "effect"
import type { IconNode } from "lucide"
import { Component, Head, Query, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html"
import { Reflection, Theme, formatClockTime, inSleepHours, resolveTheme } from "../../../packages/ui/src/index.ts"
import { Icon } from "../../../packages/ui/src/index.ts"
import { Access, SessionState, accessLayers } from "./account/Access.ts"
import { Account } from "./account/Auth.ts"
import { Keeps, keepLayer } from "./journal/Keeps.ts"
import { approvalLayer, ReviewApprovals, waiting } from "./review/Approvals.ts"
import { journalLayers } from "./journal/Queries.ts"
import { onReplicaChange, RefreshJournal, SyncMessage, syncSession } from "./sync/Session.ts"
import { AuthPage } from "./pages/AuthPage.ts"
import { CapturePage } from "./pages/CapturePage.ts"
import { RecordPage } from "./capture/RecordPage.ts"
import { Recordings } from "./review/Recordings.ts"
import { ReviewPage } from "./review/ReviewPage.ts"
import { DreamPage } from "./pages/DreamPage.ts"
import { HelpPage } from "./pages/HelpPage.ts"
import { LogbookPage } from "./pages/LogbookPage.ts"
import { PatternsPage, patternsLayers } from "./pages/PatternsPage.ts"
import { SettingsPage } from "./pages/SettingsPage.ts"
import { AppRoute } from "./routes.ts"
import { FirstRun } from "./install/FirstRun.ts"
import { PreferencesProvider, preferencesLayers } from "./settings/Preferences.ts"

// A soft keyboard can resize only the visual viewport. Keep the active
// control visible without moving focus or changing the text selection.
const fieldVisibility = () => Subscription.make("editing-viewport",
  Stream.fromEventListener(window.visualViewport ?? window, "resize").pipe(
    Stream.tap(() => Effect.sync(() => {
      const field = document.activeElement
      if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return
      const viewport = window.visualViewport
      if (viewport && viewport.scale !== 1) return
      const rect = field.getBoundingClientRect()
      const top = viewport?.offsetTop ?? 0
      if (rect.top < top || rect.bottom > top + (viewport?.height ?? innerHeight)) {
        field.scrollIntoView({ block: "center", behavior: "instant" })
      }
    })),
    Stream.drain
  ))

const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ChangedAppearance: { dark: Schema.Boolean },
  Ticked: { minutes: Schema.Number }
})

/** Keep sync across routes. A fresh visit starts only after access revalidation. */
const SyncKeeper = Html.component({
  name: "SyncKeeper",
  props: Schema.Struct({ ownerId: Schema.String, session: Schema.String }),
  // The session reports its changes here; the pages that show journal data refresh themselves.
  model: Schema.Null,
  message: SyncMessage
}).make({
  init: () => null,
  update: ($) => $.model,
  // The session name carries the access state and the resume count, so either changing restarts the session.
  subscriptions: ({ props }) => [syncSession(props.ownerId, props.session)],
  view: (h) => h.div.attr("hidden", "").attr("aria-hidden", "true")
})

/** Applies the palette to `<html>` only once the stored preferences are in. */
const ThemeHost = Html.component({
  name: "ThemeHost",
  props: Schema.Struct({ theme: Theme }),
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  head: ({ props }) => [HtmlHead.htmlData("data-theme", props.theme)],
  view: (h) => h.span.attr("hidden", "")
})

/**
 * The private part of the tree: one account with the journal services and
 * its own query cache. Re-keyed whenever the account changes or signs out,
 * so nothing of one account can show under another. It no longer owns
 * synchronization (see SyncKeeper): it only refreshes when the replica
 * changes, so leaving for Help or sign-in ends nothing that runs long.
 */
const AccountGate = Html.component({
  name: "AccountGate",
  props: Schema.Struct({
    route: AppRoute,
    ownerId: Schema.String,
    account: Schema.NullOr(Account),
    session: SessionState,
    theme: Theme,
    sleep: Schema.Boolean
  }),
  model: Schema.Null,
  message: SyncMessage,
  reads: { keeps: Keeps, reviews: ReviewApprovals }
}).make({
  init: () => null,
  update: ($) => $.run(RefreshJournal.make()),
  subscriptions: ({ props }) => [onReplicaChange(props.ownerId, null, "Changed" as const)],
  view: (h) => {
    const { ownerId, account, session, theme } = h.props
    const path = AppRoute.printPath(h.props.route)
    const { pending, saved } = h.reads.keeps
    const reviews = h.reads.reviews.filter(r => r.reference.ownerId === ownerId && r.phase !== "saved")
    const captureProps = { ownerId, theme, saved }
    const journalProps = { ownerId, account, session, theme, pendingIds: pending.map(p => p.input.id) }
    const route = h.props.route
    const privatePage = route._tag !== "Help" && route._tag !== "NotFound" && route._tag !== "SignIn"
    return h.div.class("account").children(
      h.div.class("sr-only").attr("role", "status").attr("aria-atomic", "true").children(
        saved && h.span.key(saved.operationId).children("Saved on this device")
      ),
      // Keep wake capture and recording quiet, including missed-cue notifications.
      privatePage && h.props.route._tag !== "Capture" && h.props.route._tag !== "Record" &&
        !(h.props.route._tag === "Home" && h.props.sleep) && Cues(h, { key: "cues", props: { ownerId } }),
      // Sign-in can resume an earlier route. Never interrupt capture or a review.
      (route._tag === "Logbook" || route._tag === "Trainer" || route._tag === "Patterns" ||
        (route._tag === "Home" && !h.props.sleep)) &&
        FirstRun(h, { key: "first-run", props: { ownerId } }),
      (route._tag === "Logbook" || route._tag === "ReviewQueue" || (route._tag === "Home" && !h.props.sleep)) &&
        reviews.length > 0 && h.div.class("page-head").children(reviews.map(r =>
          h.a.key("pending-review:" + r.reference.id).class("quiet-link")
            .attr("href", AppRoute.Review.href({ params: { id: r.reference.id } }))
            .children(r.phase === "cleanup" ? "Finish audio cleanup" : "Check pending review"))),
      AppRoute.match(h.props.route, {
        // Home is Capture during sleep hours and the Logbook the rest of the time.
        Home: () =>
          h.props.sleep
            ? CapturePage(h, { key: "home", props: captureProps })
            : LogbookPage(h, { key: "home", props: journalProps }),
        Capture: () => CapturePage(h, { key: path, props: captureProps }),
        Record: () => RecordPage(h, { key: path, props: { ownerId, theme } }),
        ReviewQueue: () => Recordings(h, { key: path, props: { ownerId, theme, compact: false } }),
        Review: (route) => ReviewPage(h, { key: path, props: {
          ownerId, theme, id: route.params.id,
          phase: waiting(h.reads.reviews, ownerId, route.params.id)?.phase ?? ""
        } }),
        Logbook: () => LogbookPage(h, { key: path, props: journalProps }),
        Dream: (route) => DreamPage(h, {
          key: path, props: { ownerId, id: route.params.id, theme, section: route.search.section ?? null }
        }),
        Patterns: () => PatternsPage(h, { key: path, props: { ownerId, theme } }),
        Trainer: () => TrainerPage(h, { key: path, props: { ownerId, theme } }),
        Settings: () => SettingsPage(h, { key: path, props: journalProps }),
        SignIn: () => AuthPage(h, { key: "auth", props: { theme, resume: true, redirect: true } }),
        Help: () => HelpPage(h, { key: path, props: { theme } }),
        NotFound: () => NotFoundPage(h)
      })
    )
  }
}).pipe(Component.provide([Query.layer(), journalLayers, Keeps, keepLayer, ReviewApprovals, approvalLayer, patternsLayers, RefreshJournal.layer, ListTraining.layer, SaveTraining.layer]))

/** A neutral surface with no journal content, shown while access is checked. */
const Shield = <M>(h: Html.H<M>) =>
  h.div.class("shield").attr("role", "status").attr("aria-label", "Opening Somna").children(
    Reflection(h, { class: "shield-mark" }),
    h.span.class("shield-word").children("Somna"),
    h.span.class("mn-spinner").attr("aria-hidden", "true")
  )

const TabBar = (h: Html.H<typeof AppMessage.Type>, route: AppRoute, sleep: boolean) => {
  const link = (href: string, label: string, active: boolean, icon: IconNode, capture = false) =>
    h.a
      .class("tab", capture && "tab-capture")
      .attrs({ href, "aria-current": active ? "page" : undefined })
      .children(
        capture ? h.span.class("tab-capture-btn").children(Icon(h, icon)) : Icon(h, icon),
        h.span.class("tab-label").children(label)
      )
  const at = (tag: AppRoute["_tag"]) => route._tag === tag
  return h.nav.class("tabbar").attr("aria-label", "Somna").children(
    link(AppRoute.Logbook.href(), "Logbook", at("Logbook") || at("Dream") || at("SignIn") || at("Review") || at("ReviewQueue") || (at("Home") && !sleep), BookOpen),
    link(AppRoute.Patterns.href(), "Patterns", at("Patterns"), ChartNoAxesColumn),
    link(AppRoute.Capture.href(), "Capture", at("Capture") || at("Record") || (at("Home") && sleep), Pencil, true),
    link(AppRoute.Trainer.href(), "Trainer", at("Trainer"), MoonStar),
    link(AppRoute.Settings.href(), "Settings", at("Settings"), Settings)
  )
}

const localMinutes = (epochMillis: number): number => {
  const date = new Date(epochMillis)
  return date.getHours() * 60 + date.getMinutes()
}

const NotFoundPage = <M>(h: Html.H<M>) =>
  h.div.class("page page-help").children(
    h.header.class("page-head").children(h.h1.class("page-title").children("Page not found")),
    h.div.class("page-body").children(
      h.p.class("settings-help").children("That address doesn't lead anywhere in Somna."),
      h.a.class("mn-btn mn-btn-tonal mn-btn-md").attr("href", AppRoute.Logbook.href()).children("Logbook")
    )
  )

/**
 * The application root: the route, the clock and the system appearance,
 * read beside the access and preference providers it hosts. Private pages
 * resolve only once access has; a return from the background shields the
 * private tree until its check settles.
 */
export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    route: AppRoute,
    dark: Schema.Boolean,
    // Null until the clock has been read: nothing is assumed about the hour.
    minutes: Schema.NullOr(Schema.Number),
    // Choosing the home screen again at wake-up could unmount a half-written dream.
    openedAt: Schema.NullOr(Schema.Number)
  }),
  message: AppMessage,
  reads: { access: Access, preferences: PreferencesProvider }
}).make({
  init: ($) => ({ route: $.props.route, dark: false, minutes: null, openedAt: null }),
  update: {
    ChangedRoute: ($, { route }) => ({ ...$.model, route, openedAt: $.model.minutes }),
    ChangedAppearance: ($, { dark }) => ({ ...$.model, dark }),
    Ticked: ($, { minutes }) => ({ ...$.model, minutes, openedAt: $.model.openedAt ?? minutes })
  },
  subscriptions: ({ model }) => [
    fieldVisibility(),
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    HtmlSubscription.onMediaQuery("(prefers-color-scheme: dark)", (dark) => AppMessage.ChangedAppearance({ dark })),
    Subscription.make(
      "clock",
      Stream.fromEffectSchedule(
        Effect.sync(() => AppMessage.Ticked({ minutes: localMinutes(Date.now()) })),
        Schedule.spaced("30 seconds")
      )
    )
  ],
  head: () => [Head.title("Somna"), HtmlHead.lang("en")],
  view: (h, model) => {
    const prefs = h.reads.preferences
    const access = h.reads.access
    const sleep = model.openedAt !== null && inSleepHours(prefs.prefs.sleep, model.openedAt)
    const capture = model.route._tag === "Capture" || model.route._tag === "Record" || (model.route._tag === "Home" && sleep)
    const theme = resolveTheme({
      // Record is Midnight through prep, recording and stop, whatever the hour or the
      // appearance setting, so the screen never changes around a recording.
      override: model.route._tag === "Record" ? "midnight" : prefs.prefs.theme,
      systemDark: model.dark,
      minutesOfDay: (capture ? model.openedAt : model.minutes) ?? -1,
      sleep: prefs.prefs.sleep
    })
    const clock = model.minutes === null ? "" : formatClockTime(model.minutes)
    const status = access.status
    const open = status._tag === "Open" ? status : null
    const shielded = access.away || (open !== null && open.rechecking)
    const route = model.route
    const isPublic = route._tag === "Help" || route._tag === "NotFound"

    // At launch only the neutral surface shows, until the access check settles.
    if (!prefs.loaded || model.minutes === null || (status._tag === "Checking" && !isPublic)) return Shield(h)

    const publicPage = open ? null : AppRoute.match(route, {
      Help: (help) => HelpPage(h, { key: AppRoute.printPath(help), props: { theme } }),
      NotFound: () => NotFoundPage(h),
      Home: () => null,
      Capture: () => null,
      Record: () => null,
      ReviewQueue: () => null,
      Review: () => null,
      Logbook: () => null,
      Dream: () => null,
      Patterns: () => null,
      Trainer: () => null,
      Settings: () => null,
      SignIn: () => null
    })

    return h.div.class("app").children(
      prefs.loaded && ThemeHost(h, { key: "theme", props: { theme } }),
      // Outside the route switch: an unlocked account keeps syncing on Help and sign-in too.
      open !== null && !shielded && SyncKeeper(h, {
        key: `sync:${access.generation}:${open.ownerId}`,
        props: { ownerId: open.ownerId, session: `${open.session._tag}:${access.visit}` }
      }),
      h.div.key("content").class("app-card").children(
        isPublic && !open
          ? h.main.class("main").id("main").children(publicPage)
          : h.div.class("app-live").class(shielded && "is-shielded").children(
              !isPublic && open !== null && h.header.class("topbar").children(
                h.a.class("brand").attr("href", AppRoute.Logbook.href()).children(
                  Reflection(h, { class: "brand-mark" }),
                  h.span.class("wordmark").children("Somna")
                ),
                h.span.class("clock").attr("aria-label", "Time now").children(clock)
              ),
              // The header and tabs disappear on Help. Keep the account host
              // in place while those siblings change.
              h.main.key("account-main").class("main").id("main").children(
                open === null
                  ? AuthPage(h, { key: "auth", props: { theme, resume: false, redirect: route._tag === "SignIn" } })
                  : AccountGate(h, {
                      key: `account:${access.generation}:${open.ownerId}`,
                      props: {
                        route,
                        ownerId: open.ownerId,
                        account: open.account,
                        session: open.session,
                        theme,
                        sleep
                      }
                    })
              ),
              !isPublic && open !== null && TabBar(h, route, sleep)
            ),
        // Over the private tree, not in place of it: a half-written dream survives the check.
        shielded && Shield(h)
      )
    )
  }
}).pipe(Component.provide([accessLayers, Access, preferencesLayers, PreferencesProvider]))
