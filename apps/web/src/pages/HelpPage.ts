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
          "Use a sample account, a unique password and fictional dreams. Audio is encrypted here. Local text and tags are readable in this browser profile.",
          "Sign in to the same account on each device. Kept dreams and recordings sync when Somna is open and connected. Drafts stay on the recording device.",
          "Settings → Sync shows progress and conflicting edits. Audio downloads are manual by default. Choose Last 7 days or Everything for automatic downloads on this phone.",
          "An expired session keeps the journal available here. Signing out locks it until you sign in again.",
          "Clearing site data can erase drafts, unsent changes and private copies. Backups cover synced data only."
        ])(h),
        steps("Night capture", [
          "During your sleep hours Somna opens dim, with Capture first.",
          "Type a word or tap a tag, then Keep. A tag on its own is enough.",
          "Choose Record voice and tap Start recording. Leave Somna open while you speak. You can tap tags as you go.",
          "Tap Stop to listen. Check Awaiting review in the Logbook for local drafts and kept recordings."
        ])(h),
        steps("Voice and privacy", [
          "Recording works offline. Starting live transcription sends short clips to the Somna server before you save. Live text may miss words.",
          "After Keep recording, you can separately allow transcription and vocal tone detection. Check the words and confirm a tone only if it fits.",
          "Review & Wipe saves the chosen entry. Discard removes the recording without creating a dream. Both remove audio from your account when synced. Offline devices remove their copies when they reconnect."
        ])(h),
        steps("Retention and recovery", [
          "Open Settings → Retention & backups to preview changes. Synced audio stays until confirmation or discard unless you set a cloud limit. The recording device keeps the original.",
          "Approved suggestions expire in the cloud after 30 days by default. Choose Everywhere to remove device copies too. Your own notes and tags stay.",
          "Move a dream to Recently Deleted from its entry. In Settings, restore it within 30 days or delete it permanently. Sync before the deadline. Discarding audio is permanent.",
          "The server backs up your synced journal. Audio is excluded unless you turn it on. You can verify a backup in Settings. A server operator handles full recovery."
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
