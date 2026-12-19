import type { View } from "effect/ui"
import { Redacted } from "effect"
import { Html } from "effect/ui/html"
import { Button, Notice, Sheet, Spinner, TextField } from "../../../../packages/ui/src/index.ts"
import type { Device } from "./AccountApi.ts"
import {
  AccountPanelMessage,
  count,
  describeFailure,
  describeNote,
  deviceStatus,
  labelError,
  passwordError,
  type AccountPanelModel,
  type SheetKind
} from "./AccountState.ts"
import { localStamp } from "../privacy/Shared.ts"
import { AppRoute } from "../routes.ts"

type Message = typeof AccountPanelMessage.Type
type H = Html.H<Message>

interface SecretField {
  readonly key: string
  readonly label: string
  readonly value: Redacted.Redacted<string>
  readonly update: (password: Redacted.Redacted<string>) => Message
  readonly autocomplete: "current-password" | "new-password"
  readonly problem: string | null
  readonly busy: boolean
}

/** A password field. It carries no `name`, so a form never reports what was typed. */
const secretField = (h: H, field: SecretField) =>
  TextField(h, {
    key: field.key,
    label: field.label,
    value: Redacted.value(field.value),
    error: field.problem,
    onUpdate: (password) => field.update(Redacted.make(password)),
    type: "password",
    autocomplete: field.autocomplete,
    disabled: field.busy
  })

const failure = (h: H, text: string) => Notice(h, { tone: "error", alert: true, children: [text] })
const info = (h: H, text: string) => Notice(h, { tone: "info", children: [text] })

const actions = (h: H, children: View.Children<Message, never>) => h.div.class("composer-actions").children(children)

const passwordBody = (h: H, model: AccountPanelModel) =>
  h.form.attr("novalidate", "").class("ac-form").on("submit", AccountPanelMessage.SubmittedPassword()).children(
    model.error !== null && failure(h, describeFailure(model.error, model.sheet)),
    secretField(h, {
      key: "current",
      label: "Current password",
      value: model.currentPassword,
      update: (password) => AccountPanelMessage.UpdatedCurrentPassword({ password }),
      autocomplete: "current-password",
      problem: model.tried && Redacted.value(model.currentPassword).length === 0 ? "Enter your current password." : null,
      busy: model.busy
    }),
    secretField(h, {
      key: "new",
      label: "New password",
      value: model.newPassword,
      update: (password) => AccountPanelMessage.UpdatedNewPassword({ password }),
      autocomplete: "new-password",
      problem: model.tried ? passwordError(model.newPassword) : null,
      busy: model.busy
    }),
    actions(h, [
      Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedClose() }).children("Cancel"),
      Button(h, {
        type: "submit",
        variant: "primary",
        class: "mn-wide",
        disabled: model.busy,
        focusableWhenDisabled: true
      }).children(model.busy ? "One moment…" : "Change password")
    ])
  )

const deviceItem = (h: H, device: Device, busy: boolean) =>
  h.li.key(device.id).class("ac-device").children(
    h.div.class("ac-device-text").children(
      h.span.class("ac-device-name").children(device.label, device.current ? " · This phone" : ""),
      h.span.class("ac-device-meta").children(deviceStatus(device)),
      h.span.class("ac-device-meta").children(`Last seen ${localStamp(device.lastSeen)}`)
    ),
    h.div.class("ac-device-actions").children(
      Button(h, { variant: "quiet", size: "sm", disabled: busy, onPress: AccountPanelMessage.ClickedRename({ id: device.id }) }).children("Rename"),
      !device.current && device.status === "active" &&
        Button(h, { variant: "danger", size: "sm", disabled: busy, onPress: AccountPanelMessage.ClickedLock({ id: device.id }) }).children("Lock")
    )
  )

const devicesBody = (h: H, model: AccountPanelModel) => {
  const devices = model.devices
  const locking = model.locking
  const renaming = model.renaming
  const others = devices?.some((device) => !device.current && device.status === "active") ?? false
  return h.div.class("ac-stack").children(
    model.error !== null && failure(h, describeFailure(model.error, model.sheet)),
    (model.note === "renameSaved" || model.note === "lockRequested") && info(h, describeNote(model.note)),
    locking !== null && h.div.class("ac-confirm").children(
      h.p.class("settings-help").children(
        locking._tag === "One"
          ? "Lock this device? It can still read its local journal offline until it receives the lock."
          : "Lock all other devices? They can still read their local journals offline until they receive the lock."
      ),
      actions(h, [
        Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.CancelledLock() }).children("Cancel"),
        Button(h, { variant: "danger", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ConfirmedLock() }).children(
          locking._tag === "One" ? "Lock device" : "Lock all other devices"
        )
      ])
    ),
    renaming !== null && h.form.attr("novalidate", "").class("ac-form").on("submit", AccountPanelMessage.SubmittedLabel()).children(
      TextField(h, {
        key: "label",
        label: "Device name",
        value: model.label,
        error: model.tried ? labelError(model.label) : null,
        onUpdate: (label) => AccountPanelMessage.UpdatedLabel({ label }),
        autocomplete: "off",
        maxlength: 48,
        placeholder: "Chrome on Mac",
        disabled: model.busy
      }),
      actions(h, [
        Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedCancelRename() }).children("Cancel"),
        Button(h, { type: "submit", variant: "primary", class: "mn-wide", disabled: model.busy }).children("Save name")
      ])
    ),
    devices === null && model.error === null &&
      h.p.class("settings-help").attr("role", "status").children(Spinner(h), "Reading your devices…"),
    devices !== null && devices.length === 0 && h.p.class("settings-help").children("No devices are signed in."),
    devices !== null && devices.length > 0 && h.ul.class("ac-devices").attr("aria-label", "Signed-in devices").children(
      devices.map((device) => deviceItem(h, device, model.busy))
    ),
    h.div.class("ac-actions").children(
      Button(h, { variant: "ghost", size: "sm", disabled: model.busy, onPress: AccountPanelMessage.ClickedRefreshDevices() }).children("Refresh"),
      others && Button(h, { variant: "danger", size: "sm", disabled: model.busy, onPress: AccountPanelMessage.ClickedLock({ id: null }) }).children(
        "Lock all other devices"
      )
    )
  )
}

/** Deletion asks twice: the password first, then a separate, deliberate confirmation. */
const closeBody = (h: H, model: AccountPanelModel) => {
  if (model.note === "closureRequested" || model.note === "closureUncertain") {
    return h.div.class("ac-stack").children(
      Notice(h, { tone: model.note === "closureRequested" ? "info" : "offline", children: [describeNote(model.note)] }),
      Button(h, { variant: "tonal", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedClose() }).children("Close")
    )
  }
  if (model.closeStep === 0) {
    return h.form.attr("novalidate", "").class("ac-form").on("submit", AccountPanelMessage.SubmittedClose()).children(
      model.error !== null && failure(h, describeFailure(model.error, model.sheet)),
      secretField(h, {
        key: "close",
        label: "Current password",
        value: model.closePassword,
        update: (password) => AccountPanelMessage.UpdatedClosePassword({ password }),
        autocomplete: "current-password",
        problem: model.tried && Redacted.value(model.closePassword).length === 0 ? "Enter your current password." : null,
        busy: model.busy
      }),
      actions(h, [
        Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedClose() }).children("Cancel"),
        Button(h, { type: "submit", variant: "danger", class: "mn-wide", disabled: model.busy }).children("Continue")
      ])
    )
  }
  return h.form.attr("novalidate", "").class("ac-form").on("submit", AccountPanelMessage.SubmittedClose()).children(
    h.p.class("ac-warn").children(
      "Local removal includes drafts and changes that haven’t synced. An offline device may still show its copy. Check the deletion receipt for any devices still waiting."
    ),
    h.label.class("ac-check").children(
      h.input
        .attrs({ type: "checkbox" })
        .checked(model.closeArmed)
        .on("change", ({ checked }) => AccountPanelMessage.ToggledCloseArmed({ armed: checked })),
      h.span.children("I understand this permanently deletes my account and all of its data")
    ),
    model.error !== null && failure(h, describeFailure(model.error, model.sheet)),
    actions(h, [
      Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedBackToPassword() }).children("Back"),
      Button(h, {
        type: "submit",
        variant: "danger",
        class: "mn-wide",
        disabled: model.busy || !model.closeArmed,
        focusableWhenDisabled: true
      }).children("Delete my account permanently")
    ])
  )
}

/**
 * Clearing this phone: looked at first, confirmed only on what was seen.
 * When removals are still on their way, the cost is named, and abandoning
 * them is a separate step of its own.
 */
const clearBody = (h: H, model: AccountPanelModel) => {
  const clear = model.clear
  const stack = (children: View.Children<Message, never>) => h.div.class("ac-stack").children(children)
  const keep = (label = "Keep my data") =>
    Button(h, { variant: "tonal", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedClose() }).children(label)
  const armed = (text: string) =>
    h.label.class("ac-check").children(
      h.input
        .attrs({ type: "checkbox" })
        .checked(model.clearArmed)
        .on("change", ({ checked }) => AccountPanelMessage.ToggledClearArmed({ armed: checked })),
      h.span.children(text)
    )
  switch (clear._tag) {
    case "Checking":
      return stack([
        h.p.class("settings-help").attr("role", "status").children(
          Spinner(h),
          clear.again
            ? "This phone's data changed since you looked. Nothing was cleared. Looking again…"
            : "Looking at what this phone holds…"
        ),
        keep()
      ])
    case "Unavailable":
      return stack([
        failure(h, "This phone couldn't say what clearing would discard. Nothing can be cleared until it can. Check that the journal opens, then look again."),
        actions(h, [
          Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedInspect() }).children("Look again"),
          keep()
        ])
      ])
    case "Failed":
      return stack([
        failure(h, "This phone couldn't be cleared. Sign in again and look once more before trying."),
        keep()
      ])
    case "Abandon": {
      const { wipes, withdrawals } = clear.look
      return stack([
        h.p.class("ac-warn").children(
          `Abandon ${count(wipes + withdrawals, "unconfirmed request", "unconfirmed requests")} and clear this phone? Previously synced recordings may remain playable on other devices. Unsynced notes and drafts will be lost.`
        ),
        h.p.class("settings-help").children("To remove any remaining audio, repeat the wipe on another device or sign back in here."),
        armed("I understand these requests are abandoned"),
        actions(h, [
          Button(h, { variant: "ghost", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedBackToLook() }).children("Back"),
          Button(h, {
            variant: "danger",
            class: "mn-wide",
            disabled: model.busy || !model.clearArmed,
            focusableWhenDisabled: true,
            onPress: AccountPanelMessage.ConfirmedClear()
          }).children("Clear and abandon")
        ])
      ])
    }
    default: {
      const { wipes, pending, drafts, localFields, originals, expiredOriginals, downloads, withdrawals } = clear.look
      const held = `This phone has ${count(drafts, "draft", "drafts")} and ${count(pending, "unsynced change", "unsynced changes")}.`
      // Each kind that exists nowhere else is named on its own, with its own count.
      const nowhereElse = [
        localFields > 0 && h.p.class("ac-warn").children(
          `${count(localFields, "approved field is kept locally", "approved fields are kept locally")}. Clearing removes these copies. You may have no others.`
        ),
        originals > 0 && h.p.class("ac-warn").children(
          `${count(originals, "recording was made on this phone and has not been copied anywhere else", "recordings were made on this phone and have not been copied anywhere else")}. Clearing this phone removes the only copy of the audio.`
        ),
        expiredOriginals > 0 && h.p.class("ac-warn").children(
          count(expiredOriginals, "original recording remains", "original recordings remain"), " here after cloud expiry. Clearing removes the original audio permanently."
        ),
        downloads > 0 && h.p.class("ac-warn").children(
          count(downloads, "download may", "downloads may"), " be impossible to retrieve again."
        ),
        withdrawals > 0 && h.p.class("ac-warn").children(
          count(withdrawals, "voice request still needs", "voice requests still need"), " a withdrawal or cleanup check. Clearing stops follow-up. Processing may already have started."
        )
      ]
      const changed = clear.changed
        ? info(h, "The data changed since you first looked. Check it before clearing.")
        : null
      if (wipes + withdrawals === 0) {
        return stack([
          changed,
          h.p.class("settings-help").children(held),
          ...nowhereElse,
          h.p.class("ac-warn").children("Clearing permanently removes local data, including unsynced changes. Your account and synced entries stay available."),
          actions(h, [
            keep(),
            Button(h, { variant: "danger", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ConfirmedClear() }).children("Clear this phone")
          ])
        ])
      }
      return stack([
        changed,
        h.p.class("settings-help").children(held),
        ...nowhereElse,
        wipes > 0 && h.p.class("ac-warn").children(
          `This phone is waiting for confirmation of ${count(wipes, "audio removal", "audio removals")}. Clearing it now stops delivery. Previously synced recordings may remain playable on other devices, and you’ll lose any unsynced personal notes.`
        ),
        h.p.class("settings-help").children("Reconnect and sync to check outstanding requests before clearing this phone."),
        actions(h, [
          Button(h, { variant: "primary", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedReconnectSync() }).children("Reconnect and sync"),
          keep("Wait for now")
        ]),
        h.a.class("quiet-link").attr("href", AppRoute.ReviewQueue.href()).children("Review recordings first"),
        h.p.class("settings-help").children("After clearing, sign in again to repeat unfinished wipes. This phone’s voice request references cannot be recovered."),
        Button(h, { variant: "danger", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedAbandon() }).children("Clear and abandon requests")
      ])
    }
  }
}

const signOutBody = (h: H, model: AccountPanelModel) =>
  h.div.class("ac-stack").children(
    actions(h, [
      Button(h, { variant: "tonal", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedClose() }).children("Stay signed in"),
      Button(h, { variant: "danger", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ConfirmedSignOut() }).children("Sign out and lock")
    ])
  )

const body = (h: H, model: AccountPanelModel): View.Content<Message, never> => {
  switch (model.sheet._tag) {
    case "Password":
      return passwordBody(h, model)
    case "Devices":
      return devicesBody(h, model)
    case "Clear":
      return clearBody(h, model)
    case "Close":
      return closeBody(h, model)
    case "SignOut":
      return signOutBody(h, model)
    default:
      return h.div
  }
}

/** The panel's one sheet. Its title, explanation and body follow the kind that is open. */
export const AccountSheet = (h: H, model: AccountPanelModel, title: (sheet: SheetKind) => string, description: (sheet: SheetKind) => string) =>
  Sheet(h, {
    open: model.sheet._tag !== "None",
    title: title(model.sheet),
    description: description(model.sheet),
    onRequestClose: () => AccountPanelMessage.ClickedClose(),
    children: [body(h, model)]
  })
