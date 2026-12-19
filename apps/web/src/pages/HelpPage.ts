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
        steps("Preview privacy", [
          "Use fictional dreams and a sample account. The hosted EU/EEA environment and email delivery are still under review.",
          "The server manages encryption keys and can read synced content. This browser retains local copies. Dates, identifiers and sizes may remain visible in storage.",
          "Settings shows removal receipts for synced recordings. An offline device may still hold a copy. Removal from the app cannot prove erasure from unused storage, temporary files or older media.",
          "For support, describe the steps using fictional data and include the browser version. Keep journal screens, recordings, sign-in codes and network logs private."
        ])(h),
        steps("Account access", [
          "Create an account while online. Use the latest six-digit code within 10 minutes. Wait 30 seconds before resending. In the local preview the operator retrieves codes from a private inbox.",
          "Forgot password? requests a separate code. A reset ends all sessions. Changing your password in Settings keeps the current session and locks the others when they reconnect.",
          "Settings → Devices lets you name a phone or lock a lost one. An offline phone may still open its copy until it reconnects. A lock keeps the data for a later sign-in.",
          "Clear this phone removes this account’s local journal and keys. Check sync first. Unsent changes and local drafts will be lost.",
          "Delete account requires your password and a second confirmation. This is permanent. Keep the receipt while other devices reconnect and confirm removal. An unreachable device may keep its copy.",
        ])(h),
        steps("What stays where", [
          "Use fictional entries and a unique password. Each account’s local journal content and audio use separate encryption keys. Someone using an unlocked profile may read them. The server can read synced content.",
          "Sign in to the same account on each device. Kept dreams and recordings sync when Somna is open and connected. Drafts stay on the recording device.",
          "Settings → Sync shows progress and conflicting edits. Audio downloads are manual by default. Choose Last 7 days or Everything for automatic downloads on this phone.",
          "An expired session keeps the journal available here. Signing out locks it until you sign in again.",
          "Settings → Offline access checks this installation. Repair missing app files while online. If an update is waiting, finish recording and save before closing every Somna window.",
          "Clearing site data can erase drafts, unsent changes and private copies. Backups cover synced data only."
        ])(h),
        steps("Night capture", [
          "During your sleep hours Somna opens dim, with Capture first.",
          "Type a word or tap a tag, then Keep. A tag on its own is enough.",
          "Choose Record voice and tap Start recording. Leave Somna open while you speak. You can tap tags as you go.",
          "If you choose Hold to record in Settings, releasing keeps and syncs the take. Slide up for hands-free recording, then tap Stop to review a local draft.",
          "Tap Stop to listen. Check Awaiting review in the Logbook for local drafts and kept recordings."
        ])(h),
        steps("Voice and privacy", [
          "Recording works offline. Starting live transcription sends short clips to the Somna server before you save. Live text may miss words.",
          "After Keep recording, you can separately allow transcription and vocal tone detection. Check the words and confirm a tone only if it fits.",
          "Offline, choose Queue and leave for an eligible saved recording. Cancel in the Logbook. Somna checks the account and recording after reconnecting. A request interrupted after sending needs a new attempt.",
          "Review & Wipe saves the chosen entry. Discard removes the recording without creating a dream. Both request audio removal when synced. Check each device’s receipt after it reconnects."
        ])(h),
        steps("Retention and recovery", [
          "Open Settings → Retention & backups to preview changes. Synced audio stays until confirmation or discard unless you set a cloud limit. The recording device keeps the original.",
          "Approved suggestions expire in the cloud after 30 days by default. Choose Everywhere to remove device copies too. Your own notes and tags stay.",
          "Move a dream to Recently Deleted from its entry. In Settings, restore it within 30 days or delete it permanently. Sync before the deadline. Discarding audio is permanent.",
          "The server backs up your synced journal. Audio is excluded unless you turn it on. You can verify a backup in Settings. A server operator handles full recovery."
        ])(h),
        steps("Finding patterns and practising", [
          "Find a dream searches this phone by words, tags and local date. Manage names and pins in Settings. Preview a merge to see which dreams it affects.",
          "Open Patterns for a map or list. Personal dreams and the 25 fictional examples stay separate. Check the underlying dreams and group sizes before interpreting a connection.",
          "Choose techniques in Trainer. You can practise independently, change how often prompts appear, or skip a question. History and Sleep let you correct practice and session links.",
          "Open Trainer → Timing to choose a technique and set a daytime reminder. Keep Somna visible for in-app cues and timers. Use your phone’s Clock for wake-up alarms. A reminder never logs practice.",
          "For a reminder when Somna is closed, turn on background reminders on each device where available. On iPhone, open Somna from the Home Screen first. For an in-app cue only, uncheck “Include in background reminders” on that plan.",
          "If you opt in, Somna sends upcoming times and your browser subscription to the server. Your browser’s push service can see when Somna sends a message. The notification says “Time for a pause.”",
          "Check the next time and the date your schedule ends. Reopen Somna online before then and after changing time zones. Turning reminders off works on this device immediately. Reconnect to finish removing the server schedule.",
        ])(h),
        steps("Exploring a dream", [
          "Open a saved dream. Below it, Self-reflection and World Mythologies are optional. Nothing in Somna tells you what a dream means.",
          "Self-reflection asks about waking feelings, traces of yesterday and your own associations. Answer in your own words or skip. The Jungian lens is a second, optional layer.",
          "World Mythologies offers short retellings of stories from different traditions. They are kept on this phone. A source link opens another website in a new tab, only when you tap it.",
          "Notes belong to the dream. They sync with it, encrypted, and are removed with it. If a note has two versions, the Logbook marks the dream so you can choose which to keep."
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
