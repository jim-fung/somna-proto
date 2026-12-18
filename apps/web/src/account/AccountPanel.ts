import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { Command, Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Notice } from "../../../../packages/ui/src/index.ts"
import { Access, AccessMessage } from "./Access.ts"
import { Auth, type AuthRejected, type AuthUnreachable } from "./Auth.ts"
import {
  AccountRefused,
  AccountUnavailable,
  listDevices,
  renameDevice,
  revokeDevices
} from "./AccountApi.ts"
import { checkDevices, clearDevice, ClearChanged, ClearUnavailable, previewClear, requestClosure, takeClosureRefusal } from "./Devices.ts"
import { retry } from "../sync/Runtime.ts"
import { AccountSheet } from "./AccountForms.ts"
import { DismissOutcome, ReadSignOut, RetrySignOut, SignOutNotice } from "./SignOutState.ts"
import {
  AccountPanelModel,
  AccountPanelMessage,
  ClearState,
  LockTarget,
  SheetKind,
  clearLook,
  describeFailure,
  describeNote,
  emptySecret,
  labelError,
  passwordError,
  sheetDescription,
  sheetStart,
  sheetTitle,
  type Failure
} from "./AccountState.ts"

type Refusal = AccountRefused | AccountUnavailable | AuthRejected | AuthUnreachable

/** Every refusal becomes one of a few safe reasons; a service that could not be reached is "unreachable". */
const failureOf = (error: Refusal): Failure =>
  "reason" in error
    ? error.reason === "credentials" || error.reason === "forbidden" || error.reason === "rateLimited" || error.reason === "unknown"
      ? error.reason
      : "unknown"
    : "unreachable"

const refusedAction = (error: Refusal) => AccountPanelMessage.AccountActionFailed({ reason: failureOf(error) })

/** Reads the list; a failure keeps whatever was read before and says so. */
const loadDevices = (ownerId: string) =>
  Effect.map(listDevices(ownerId), (devices) => AccountPanelMessage.DevicesLoaded({ devices })).pipe(
    Effect.catch((error) => Effect.succeed(AccountPanelMessage.DevicesFailed({ reason: failureOf(error) })))
  )

class ChangePassword extends Command.Service<ChangePassword>()("somna/account/ChangePassword", {
  args: { ownerId: Schema.String, currentPassword: Schema.Redacted(Schema.String), newPassword: Schema.Redacted(Schema.String) },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const auth = yield* Auth
    return ({ ownerId, currentPassword, newPassword }) =>
      auth.changePassword({ ownerId, currentPassword, newPassword }).pipe(
        Effect.match({ onSuccess: () => AccountPanelMessage.PasswordChanged(), onFailure: refusedAction })
      )
  }))
}

class RenameDevice extends Command.Service<RenameDevice>()("somna/account/RenameDevice", {
  args: { ownerId: Schema.String, id: Schema.String, label: Schema.String },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id, label }) =>
      renameDevice(ownerId, id, label).pipe(
        Effect.match({ onSuccess: () => AccountPanelMessage.DeviceDone({ note: "renameSaved" }), onFailure: refusedAction })
      )
  }))
}

class RevokeDevices extends Command.Service<RevokeDevices>()("somna/account/RevokeDevices", {
  args: { ownerId: Schema.String, id: Schema.NullOr(Schema.String) },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id }) =>
      revokeDevices(ownerId, id).pipe(
        Effect.match({ onSuccess: () => AccountPanelMessage.DeviceDone({ note: "lockRequested" }), onFailure: refusedAction })
      )
  }))
}

/** Deletes the account. An answer that never arrived is reported as uncertain, never as done. */
class CloseAccount extends Command.Service<CloseAccount>()("somna/account/CloseAccount", {
  args: { ownerId: Schema.String, password: Schema.Redacted(Schema.String) },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, password }) =>
      // The request pauses this phone at once, so this panel usually closes before
      // the answer arrives. Everything that must outlive it is kept by requestClosure.
      Effect.tryPromise(() => requestClosure(ownerId, password)).pipe(
        Effect.match({
          onSuccess: () => AccountPanelMessage.Closed(),
          onFailure: () => AccountPanelMessage.ClosureUncertain()
        })
      )
  }))
}

/** Asks this phone to act on decisions already made for it. It decides nothing by itself. */
class CheckDevices extends Command.Service<CheckDevices>()("somna/account/CheckDevices", {}) {
  static readonly layer = this.toLayer(Effect.sync(() => () => Effect.tryPromise(() => checkDevices()).pipe(Effect.catch(() => Effect.void))))
}

/** Looks at what clearing this phone would discard. A journal that cannot answer gives nothing to confirm. */
class InspectClear extends Command.Service<InspectClear>()("somna/account/InspectClear", {
  args: { ownerId: Schema.String },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) =>
    Effect.tryPromise(() => previewClear(ownerId)).pipe(
      Effect.match({
        onSuccess: (seen) => AccountPanelMessage.Inspected({ look: clearLook(seen), changed: false }),
        onFailure: () => AccountPanelMessage.InspectFailed()
      })
    )))
}

/** Wakes sync, gives it a moment to send, and looks again. */
class ReconnectAndSync extends Command.Service<ReconnectAndSync>()("somna/account/ReconnectAndSync", {
  args: { ownerId: Schema.String },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) =>
    Effect.gen(function*() {
      yield* Effect.sync(() => retry(ownerId))
      yield* Effect.sleep("5 seconds")
      const seen = yield* Effect.tryPromise(() => previewClear(ownerId))
      return AccountPanelMessage.Inspected({ look: clearLook(seen), changed: false })
    }).pipe(
      Effect.catch(() => Effect.succeed(AccountPanelMessage.InspectFailed()))
    )))
}

/**
 * The clear itself, with the token of the inspection that was shown. Nothing
 * is cleared if the journal changed since, or cannot say: the phone stays as
 * it is. A clear that finished locked this phone, so nothing is left to tell.
 */
class ClearDevice extends Command.Service<ClearDevice>()("somna/account/ClearDevice", {
  args: { ownerId: Schema.String, token: Schema.Redacted(Schema.String) },
  success: AccountPanelMessage
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, token }) =>
    Effect.tryPromise({ try: () => clearDevice(ownerId, Redacted.value(token)), catch: error => error }).pipe(
      Effect.match({
        onSuccess: () => AccountPanelMessage.Cleared(),
        onFailure: (error) =>
          AccountPanelMessage.ClearRefused({
            reason: error instanceof ClearChanged
              ? "changed"
              : error instanceof ClearUnavailable
              ? "unavailable"
              : "failed"
          })
      })
    )))
}

const row = (
  h: Html.H<typeof AccountPanelMessage.Type>,
  label: string,
  hint: string,
  sheet: typeof SheetKind.Type,
  danger: boolean
) =>
  Button(h, { variant: "ghost", class: "ac-row", onPress: AccountPanelMessage.ClickedOpen({ sheet }) }).children(
    h.span.class("ac-row-label", danger && "is-danger").children(label),
    h.span.class("ac-row-hint").children(hint)
  )

/**
 * The account on this phone: its password, its devices, and what happens to
 * this phone's data. Signing out, clearing this phone and deleting the
 * account are three different acts, and each asks first. Deletion is never
 * carried out locally: this phone acts only on a closure the server confirms.
 */
export const AccountPanel = Html.component({
  name: "AccountPanel",
  props: Schema.Struct({ ownerId: Schema.String, email: Schema.NullOr(Schema.String) }),
  model: AccountPanelModel,
  message: AccountPanelMessage,
  reads: { access: Access },
  restore: false
}).make({
  init: () => sheetStart(SheetKind.None()),
  update: {
    // A sheet opens clean. Devices also get the decisions waiting for this phone applied first.
    ClickedOpen: ($, { sheet }) => {
      if (sheet._tag === "None" || $.model.busy) return $.model
      // Devices first get the decisions waiting for this phone applied. Clearing is looked at before it can be confirmed.
      if (sheet._tag === "Devices") return $.set(sheetStart(sheet)).run(CheckDevices.make())
      return sheet._tag === "Clear" ? $.set(sheetStart(sheet)).run(InspectClear.make({ ownerId: $.props.ownerId })) : $.set(sheetStart(sheet))
    },
    // A note outlives its sheet: the panel keeps saying what was done.
    ClickedClose: ($) => ($.model.busy ? $.model : { ...sheetStart(SheetKind.None()), note: $.model.note }),
    UpdatedCurrentPassword: ($, { password }) => $.evolve({ currentPassword: password, error: null, tried: false }),
    UpdatedNewPassword: ($, { password }) => $.evolve({ newPassword: password, error: null, tried: false }),
    UpdatedClosePassword: ($, { password }) => $.evolve({ closePassword: password, error: null, tried: false }),
    SubmittedPassword: ($) => {
      if ($.model.busy || $.model.sheet._tag !== "Password") return $.model
      const problem = Redacted.value($.model.currentPassword).length === 0
        ? "Enter your current password."
        : passwordError($.model.newPassword)
      return problem !== null
        ? $.evolve({ tried: true, error: null })
        : $.evolve({ tried: false, busy: true, error: null, note: null }).run(
            ChangePassword.make({
              ownerId: $.props.ownerId,
              currentPassword: $.model.currentPassword,
              newPassword: $.model.newPassword
            })
          )
    },
    // Deletion asks twice: the password first, then a separate, deliberate confirmation.
    SubmittedClose: ($) => {
      if ($.model.busy || $.model.sheet._tag !== "Close") return $.model
      if ($.model.closeStep === 0) {
        return Redacted.value($.model.closePassword).length === 0
          ? $.evolve({ tried: true, error: null })
          : $.evolve({ tried: false, error: null, closeStep: 1 })
      }
      return $.model.closeArmed
        ? $.evolve({ busy: true, error: null, note: null }).run(
            CloseAccount.make({ ownerId: $.props.ownerId, password: $.model.closePassword })
          )
        : $.model
    },
    ToggledCloseArmed: ($, { armed }) => $.evolve({ closeArmed: armed }),
    ClickedBackToPassword: ($) => $.evolve({ closeStep: 0, closeArmed: false, closePassword: emptySecret, error: null, tried: false }),
    // A refresh first applies decisions waiting for this phone, then reads the list again.
    ClickedRefreshDevices: ($) =>
      $.model.busy
        ? $.model
        : $.set({ ...$.model, deviceAttempt: $.model.deviceAttempt + 1, error: null, note: null }).run(CheckDevices.make()),
    ClickedRename: ($, { id }) => {
      const device = $.model.devices?.find((entry) => entry.id === id)
      return device === undefined || $.model.busy
        ? $.model
        : $.evolve({ renaming: id, label: device.label, locking: null, error: null, tried: false })
    },
    ClickedCancelRename: ($) => $.evolve({ renaming: null, label: "", error: null, tried: false }),
    UpdatedLabel: ($, { label }) => $.evolve({ label, error: null, tried: false }),
    SubmittedLabel: ($) => {
      const id = $.model.renaming
      if (id === null || $.model.busy) return $.model
      const problem = labelError($.model.label)
      return problem !== null
        ? $.evolve({ tried: true })
        : $.evolve({ busy: true, error: null, note: null }).run(
            RenameDevice.make({ ownerId: $.props.ownerId, id, label: $.model.label.trim() })
          )
    },
    // Locking asks first. It is a sign-out for the device, not a deletion.
    ClickedLock: ($, { id }) =>
      $.model.busy
        ? $.model
        : $.evolve({ locking: id === null ? LockTarget.Others() : LockTarget.One({ id }), renaming: null, error: null }),
    ConfirmedLock: ($) => {
      const target = $.model.locking
      if (target === null || $.model.busy) return $.model
      return $.evolve({ busy: true, locking: null, error: null, note: null }).run(
        RevokeDevices.make({ ownerId: $.props.ownerId, id: target._tag === "One" ? target.id : null })
      )
    },
    CancelledLock: ($) => $.evolve({ locking: null }),
    ConfirmedSignOut: ($) =>
      $.model.busy ? $.model : $.set(sheetStart(SheetKind.None())).send(Access, AccessMessage.RequestedSignOut()),
    // Clearing: look first, then confirm what was seen. Unsent removals need their own step.
    ClickedInspect: ($) =>
      $.model.busy || $.model.sheet._tag !== "Clear"
        ? $.model
        : $.evolve({ clear: ClearState.Checking({ again: false }) }).run(InspectClear.make({ ownerId: $.props.ownerId })),
    Inspected: ($, { look, changed }) => {
      // A look that follows a refusal says why it was needed.
      const again = $.model.clear._tag === "Checking" && $.model.clear.again
      return { ...$.model, clearArmed: false, clear: ClearState.Ready({ look, changed: changed || again }) }
    },
    // Nothing may be confirmed when the journal cannot say what would be lost.
    InspectFailed: ($) => ({ ...$.model, clearArmed: false, clear: ClearState.Unavailable() }),
    ClickedReconnectSync: ($) =>
      $.model.busy || ($.model.clear._tag !== "Ready" && $.model.clear._tag !== "Unavailable")
        ? $.model
        : $.evolve({ clearArmed: false, clear: ClearState.Checking({ again: false }) }).run(
            ReconnectAndSync.make({ ownerId: $.props.ownerId })
          ),
    ClickedAbandon: ($) =>
      $.model.busy || $.model.clear._tag !== "Ready"
        ? $.model
        : $.evolve({ clearArmed: false, clear: ClearState.Abandon({ look: $.model.clear.look }) }),
    ToggledClearArmed: ($, { armed }) => $.evolve({ clearArmed: armed }),
    ClickedBackToLook: ($) =>
      $.model.clear._tag !== "Abandon" ? $.model : { ...$.model, clearArmed: false, clear: ClearState.Ready({ look: $.model.clear.look, changed: false }) },
    ConfirmedClear: ($) => {
      const clear = $.model.clear
      if ($.model.busy || $.model.sheet._tag !== "Clear") return $.model
      // With removals still on their way, the only way is the separate step that accepts abandoning them.
      if (clear._tag === "Ready" && clear.look.wipes + clear.look.withdrawals > 0) return $.model
      if (clear._tag === "Abandon" && !$.model.clearArmed) return $.model
      const look = clear._tag === "Ready" || clear._tag === "Abandon" ? clear.look : null
      return look === null ? $.model : $.evolve({ busy: true }).run(ClearDevice.make({ ownerId: $.props.ownerId, token: look.token }))
    },
    // Changed: nothing was cleared, and the phone is looked at again before anything else.
    ClearRefused: ($, { reason }) =>
      reason === "changed"
        ? $.evolve({ busy: false, clearArmed: false, clear: ClearState.Checking({ again: true }) }).run(
            InspectClear.make({ ownerId: $.props.ownerId })
          )
        : {
            ...$.model,
            busy: false,
            clearArmed: false,
            clear: reason === "unavailable" ? ClearState.Unavailable() : ClearState.Failed()
          },
    Cleared: ($) => ({ ...$.model, busy: false }),
    PasswordChanged: ($) => ({ ...sheetStart(SheetKind.None()), note: "passwordChanged" }),
    DevicesLoaded: ($, { devices }) => ({ ...$.model, devices, busy: false, renaming: null, locking: null }),
    // A list that was read before stays on screen with the failure; it is not drawn as empty.
    DevicesFailed: ($, { reason }) => ({ ...$.model, busy: false, error: reason }),
    // The list is read again rather than edited by hand, so it shows what the server holds.
    DeviceDone: ($, { note }) => ({
      ...$.model,
      busy: false,
      note,
      renaming: null,
      locking: null,
      deviceAttempt: $.model.deviceAttempt + 1
    }),
    AccountActionFailed: ($, { reason }) => ({
      ...$.model,
      busy: false,
      error: reason,
      // A refused current password is cleared before the next try.
      currentPassword: reason === "credentials" ? emptySecret : $.model.currentPassword
    }),
    // Confirmed, or uncertain: either way this phone asks what the closure means for it. Nothing is erased on trust.
    Closed: ($) =>
      $.evolve({ busy: false, closePassword: emptySecret, closeArmed: false, note: "closureRequested" }).run(CheckDevices.make()),
    ClosureUncertain: ($) =>
      $.evolve({ busy: false, closePassword: emptySecret, closeArmed: false, note: "closureUncertain" }).run(CheckDevices.make()),
    ClosureRefused: ($, { reason }) => ({
      ...$.model,
      busy: false,
      closeStep: 0,
      closePassword: emptySecret,
      closeArmed: false,
      error: $.model.sheet._tag === "None" ? null : reason,
      note: $.model.sheet._tag === "None" ? "closureRefused" : null
    })
  },
  subscriptions: ({ props, model }) => [
    Subscription.make("refusal", [props.ownerId] as const, ([owner]) => Stream.suspend(() =>
      takeClosureRefusal(owner) ? Stream.make(AccountPanelMessage.ClosureRefused({ reason: "forbidden" })) : Stream.empty)),
    model.sheet._tag === "Devices" &&
      Subscription.make("devices", [props.ownerId, model.deviceAttempt] as const, ([owner]) =>
        Stream.fromEffect(loadDevices(owner)))
  ],
  view: (h, model) =>
    h.section.class("settings-group", "ac-account").attr("aria-live", "polite").children(
      h.h2.class("settings-title").children("Account"),
      h.props.email !== null && h.p.class("settings-account").children(
        h.span.class("settings-account-email").children(h.props.email)
      ),
      h.p.class("settings-help").children("Your password, your devices, and what happens to the data on this phone."),
      h.div.class("ac-list").children(
        row(h, "Password", "Change password", SheetKind.Password(), false),
        row(h, "Devices", "Manage and lock", SheetKind.Devices(), false),
        row(h, "Sign out", "Locks this phone and ends the session", SheetKind.SignOut(), false),
        h.div.class("ac-sep").attr("role", "separator"),
        row(h, "Clear this phone", "Removes its local data", SheetKind.Clear(), true),
        row(h, "Delete account", "Permanent removal", SheetKind.Close(), true)
      ),
      model.sheet._tag === "None" && model.error !== null && Notice(h, {
        tone: "error",
        alert: true,
        children: [describeFailure(model.error, model.sheet)]
      }),
      model.sheet._tag === "None" && model.note !== null && Notice(h, {
        tone: model.note === "closureRefused" ? "error" : model.note === "closureUncertain" ? "offline" : model.note === "closureRequested" ? "info" : "success",
        children: [describeNote(model.note)]
      }),
      SignOutNotice(h, {}),
      AccountSheet(h, model, sheetTitle, sheetDescription)
    )
}).pipe(
  Component.provide(
    Layer.mergeAll(
      ChangePassword.layer,
      RenameDevice.layer,
      RevokeDevices.layer,
      CloseAccount.layer,
      CheckDevices.layer,
      InspectClear.layer,
      ReconnectAndSync.layer,
      ClearDevice.layer,
      ReadSignOut.layer,
      RetrySignOut.layer,
      DismissOutcome.layer
    ).pipe(Layer.provide(Auth.layer))
  )
)
