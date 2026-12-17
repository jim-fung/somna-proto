import type { View } from "effect/ui"
import { Redacted } from "effect"
import { Html } from "effect/ui/html"
import { Button, Notice, Sheet, Spinner, TextField } from "../../../../packages/ui/src/index.ts"
import type { Device } from "./AccountApi.ts"
import {
  AccountPanelMessage,
  describeFailure,
  describeNote,
  deviceStatus,
  labelError,
  passwordError,
  type AccountPanelModel,
  type SheetKind
} from "./AccountState.ts"
import { localStamp } from "../privacy/Shared.ts"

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

const clearBody = (h: H, model: AccountPanelModel) =>
  h.div.class("ac-stack").children(
    h.p.class("ac-warn").children(
      "Anything on this phone that hasn't synced yet is lost. Nothing else is affected."
    ),
    actions(h, [
      Button(h, { variant: "tonal", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ClickedClose() }).children("Keep my data"),
      Button(h, { variant: "danger", class: "mn-wide", disabled: model.busy, onPress: AccountPanelMessage.ConfirmedClear() }).children("Clear this phone")
    ])
  )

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
