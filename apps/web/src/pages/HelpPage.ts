import { ArrowLeft, Smartphone } from "lucide"
import { Schema } from "effect"
import { Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Reflection, Sheet, Theme } from "../../../../packages/ui/src/index.ts"
import { AppRoute } from "../routes.ts"

const HelpMessage = UiSchema.TaggedEnum({ RequestedInstall: {}, ClosedInstall: {} })

const steps = (title: string, items: ReadonlyArray<string>) => (h: Html.H<typeof HelpMessage.Type>) =>
  h.section.class("help-section").children(
    h.h2.class("settings-title").children(title),
    h.ol.class("help-steps").children(items.map((item) => h.li.children(item)))
  )

/**
 * Public install help and the plain facts about this version. It needs no
 * account and shows no journal.
 */
export const HelpPage = Html.component({
  name: "HelpPage",
  props: Schema.Struct({ theme: Theme }),
  model: Schema.Struct({ install: Schema.Boolean }),
  message: HelpMessage
}).make({
  init: () => ({ install: false }),
  update: {
    RequestedInstall: ($) => $.evolve({ install: true }),
    ClosedInstall: ($) => $.evolve({ install: false })
  },
  head: () => [Head.title("Install help")],
  view: (h, model) =>
    h.div.class("page page-help").children(
      h.header.class("page-head").children(
        h.a.class("back-link").attr("href", AppRoute.Home.href()).children(Icon(h, ArrowLeft), "Somna")
      ),
      h.div.class("page-body").children(
        h.section.class("help-section").children(
          Reflection(h, { class: "empty-mark" }),
          h.h1.class("page-title").children("Install Somna"),
          h.p.class("settings-help").children(
            "After installing, open Somna from your home screen and sign in online. Check Offline access in Settings before relying on it overnight."
          ),
          Button(h, { variant: "tonal", onPress: HelpMessage.RequestedInstall() }).children(Icon(h, Smartphone), "Add to your home screen")
        ),
        steps("What stays where", [
          "Your account uses the local development server. Use a sample email and a unique password.",
          "Dreams stay in this browser. This preview has no application-level encryption, backups or sync. Use fictional entries.",
          "An expired session keeps the journal available here. Signing out locks it until you sign in again.",
          "Clearing site data or removing the app can permanently erase your journal."
        ])(h),
        steps("Night capture", [
          "During your sleep hours Somna opens dim, with Capture first.",
          "Type a word or tap a tag, then Keep. A tag on its own is enough.",
          "Voice recording comes in a later update. Somna never asks for your microphone here."
        ])(h),
        h.p.class("auth-fine").children("Somna V1 preview"),
        Sheet(h, {
          open: model.install,
          title: "Add to your home screen",
          description: "The steps vary by phone and browser version.",
          onRequestClose: () => HelpMessage.ClosedInstall(),
          children: [
            steps("Android", [
              "Open Somna in Chrome.",
              "Tap the browser menu, then Install app or Add to Home screen.",
              "Open Somna from your home screen and sign in once while online."
            ])(h),
            steps("iPhone", [
              "Open Somna in Safari.",
              "Tap Share, then Add to Home Screen. If Open as Web App appears, leave it on.",
              "Open Somna from your home screen and sign in once while online."
            ])(h),
            Button(h, { variant: "primary", size: "lg", class: "mn-wide", onPress: HelpMessage.ClosedInstall() }).children("Done")
          ]
        })
      )
    )
})
