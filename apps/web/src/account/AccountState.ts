import { Redacted, Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Device } from "./AccountApi.ts"
import type { ClearPreview } from "./Devices.ts"
import { NEW_PASSWORD_MIN, PASSWORD_MAX } from "./Auth.ts"

/**
 * What the journal said clearing this phone would discard. The token is its
 * word for exactly that state; it is kept redacted and shown nowhere. The
 * last three counts are copies that exist nowhere else: approved details
 * that survive only on this phone, recordings made here whose audio has
 * not been copied, and removal requests that have not reached the server.
 */
export const ClearLook = Schema.Struct({
  wipes: Schema.Number,
  pending: Schema.Number,
  drafts: Schema.Number,
  localFields: Schema.Number,
  originals: Schema.Number,
  expiredOriginals: Schema.Number,
  downloads: Schema.Number,
  withdrawals: Schema.Number,
  token: Schema.Redacted(Schema.String)
})
export type ClearLook = typeof ClearLook.Type

export const clearLook = (seen: ClearPreview): ClearLook => ({
  wipes: seen.wipes,
  pending: seen.pending,
  drafts: seen.drafts,
  localFields: seen.localFields,
  originals: seen.originals,
  expiredOriginals: seen.expiredOriginals,
  downloads: seen.downloads,
  withdrawals: seen.withdrawals,
  token: Redacted.make(seen.token)
})

/** Where clearing this phone stands. It is looked at before anything can be confirmed. */
export const ClearState = UiSchema.TaggedEnum({
  /** Reading what this phone holds. `again`: the data changed since the last look. */
  Checking: { again: Schema.Boolean },
  /** The journal could not say. Nothing is offered. */
  Unavailable: {},
  /** Inspected. `changed`: the data is not what was seen at first, so look again before clearing. */
  Ready: { look: ClearLook, changed: Schema.Boolean },
  /** The separate step that abandons unsent removals. */
  Abandon: { look: ClearLook },
  /** The clear could not be completed. */
  Failed: {}
})
export type ClearState = typeof ClearState.Type

export const count = (n: number, one: string, many: string): string => (n === 1 ? `1 ${one}` : `${n} ${many}`)

/** The one sheet the account panel shows at a time. */
export const SheetKind = UiSchema.TaggedEnum({
  None: {},
  Password: {},
  Devices: {},
  Clear: {},
  Close: {},
  SignOut: {}
})
export type SheetKind = typeof SheetKind.Type

/** Which devices a lock covers: one other device, or all of them. */
export const LockTarget = UiSchema.TaggedEnum({
  One: { id: Schema.String },
  Others: {}
})
export type LockTarget = typeof LockTarget.Type

export const Secret = Schema.Redacted(Schema.String)

export const Failure = Schema.Literals(["credentials", "forbidden", "rateLimited", "unknown", "unreachable"])
export type Failure = typeof Failure.Type

export const Note = Schema.Literals(["passwordChanged", "renameSaved", "lockRequested", "closureRequested", "closureRefused", "closureUncertain"])
export type Note = typeof Note.Type

/** A device name is short and, like "Chrome on Mac", says nothing personal. */
export const LABEL_MAX = 48

export const AccountPanelModel = Schema.Struct({
  sheet: SheetKind,
  busy: Schema.Boolean,
  /** A submit was tried, so field problems are shown. */
  tried: Schema.Boolean,
  error: Schema.NullOr(Failure),
  note: Schema.NullOr(Note),
  currentPassword: Secret,
  newPassword: Secret,
  closePassword: Secret,
  clear: ClearState,
  /** The deliberate confirmation that abandons unsent removals. */
  clearArmed: Schema.Boolean,
  /** Deletion: 0 asks for the password, 1 asks for the deliberate confirmation. */
  closeStep: Schema.Number,
  /** The second, deliberate confirmation of account deletion. */
  closeArmed: Schema.Boolean,
  /** Null while reading, so an unanswered list is never drawn as empty. */
  devices: Schema.NullOr(Schema.Array(Device)),
  deviceAttempt: Schema.Number,
  renaming: Schema.NullOr(Schema.String),
  label: Schema.String,
  locking: Schema.NullOr(LockTarget)
})
export type AccountPanelModel = typeof AccountPanelModel.Type

export const AccountPanelMessage = UiSchema.TaggedEnum({
  ClickedOpen: { sheet: SheetKind },
  ClickedClose: {},
  UpdatedCurrentPassword: { password: Secret },
  UpdatedNewPassword: { password: Secret },
  UpdatedClosePassword: { password: Secret },
  SubmittedPassword: {},
  SubmittedClose: {},
  ToggledCloseArmed: { armed: Schema.Boolean },
  ClickedBackToPassword: {},
  ClickedRefreshDevices: {},
  ClickedRename: { id: Schema.String },
  ClickedCancelRename: {},
  UpdatedLabel: { label: Schema.String },
  SubmittedLabel: {},
  ClickedLock: { id: Schema.NullOr(Schema.String) },
  ConfirmedLock: {},
  CancelledLock: {},
  ConfirmedSignOut: {},
  ClickedInspect: {},
  ClickedReconnectSync: {},
  ClickedAbandon: {},
  ToggledClearArmed: { armed: Schema.Boolean },
  ClickedBackToLook: {},
  Inspected: { look: ClearLook, changed: Schema.Boolean },
  InspectFailed: {},
  /** The final clear, with the token of the inspection that was shown. */
  ConfirmedClear: {},
  ClearRefused: { reason: Schema.Literals(["changed", "unavailable", "failed"]) },
  Cleared: {},
  PasswordChanged: {},
  DevicesLoaded: { devices: Schema.Array(Device) },
  DevicesFailed: { reason: Failure },
  DeviceDone: { note: Schema.Literals(["renameSaved", "lockRequested"]) },
  AccountActionFailed: { reason: Failure },
  Closed: {},
  ClosureRefused: { reason: Failure },
  ClosureUncertain: {}
})
export type AccountPanelMessage = typeof AccountPanelMessage.Type

export const emptySecret = Redacted.make("")

/** A sheet starting clean: no typed secret, no error, no note. */
export const sheetStart = (sheet: SheetKind): AccountPanelModel => ({
  sheet,
  busy: false,
  tried: false,
  error: null,
  note: null,
  currentPassword: emptySecret,
  newPassword: emptySecret,
  closePassword: emptySecret,
  clear: ClearState.Checking({ again: false }),
  clearArmed: false,
  closeStep: 0,
  closeArmed: false,
  devices: null,
  deviceAttempt: 0,
  renaming: null,
  label: "",
  locking: null
})

export const passwordError = (password: Redacted.Redacted<string>): string | null => {
  const length = Redacted.value(password).length
  return length < NEW_PASSWORD_MIN
    ? `Use at least ${NEW_PASSWORD_MIN} characters.`
    : length > PASSWORD_MAX
    ? `Use at most ${PASSWORD_MAX} characters.`
    : null
}

export const labelError = (label: string): string | null => {
  const length = label.trim().length
  return length === 0 ? "Give the device a name." : length > LABEL_MAX ? `Use at most ${LABEL_MAX} characters.` : null
}

/** "credentials" means a different thing on each sheet; every reason is safe to show. */
export const describeFailure = (reason: Failure, sheet: SheetKind): string => {
  switch (reason) {
    case "credentials":
      return sheet._tag === "Password"
        ? "That isn't your current password."
        : sheet._tag === "Close"
        ? "That password isn't right."
        : "Your session has ended. Sign in again."
    case "forbidden":
      return sheet._tag === "Close" ? "Check your current password and try again." : "That isn't allowed for this account right now."
    case "rateLimited":
      return "Too many tries. Wait a few minutes, then try again."
    case "unreachable":
      return "Couldn't reach the account service. Check your connection and try again."
    default:
      return "That couldn't be completed. Try again."
  }
}

export const describeNote = (note: Note): string => {
  switch (note) {
    case "passwordChanged":
      return "Password changed. You’re still signed in here. Other devices lock when they next connect."
    case "renameSaved":
      return "Device name saved."
    case "lockRequested":
      return "Lock requested. Local copies stay on the device. It locks when it next connects."
    case "closureRefused":
      return "Your account is still open. Check your password and connection before trying again."
    case "closureRequested":
      return "Deletion requested. This phone locks and erases its data for the account once the closure is verified."
    default:
      return "Unable to start deletion safely. Check this device’s storage and sign in again."
  }
}

export const deviceStatus = (device: Device): string => {
  switch (device.status) {
    case "active":
      return "Active"
    case "lock":
      return device.acknowledged ? "Locked" : "Lock requested · waiting for the device"
    default:
      return device.acknowledged ? "Erased" : "Erasing · waiting for the device to reconnect"
  }
}

export const sheetTitle = (sheet: SheetKind): string => {
  switch (sheet._tag) {
    case "Password":
      return "Change password"
    case "Devices":
      return "Your devices"
    case "Clear":
      return "Clear this phone?"
    case "Close":
      return "Delete this account?"
    case "SignOut":
      return "Sign out of this phone?"
    default:
      return "Account"
  }
}

export const sheetDescription = (sheet: SheetKind): string => {
  switch (sheet._tag) {
    case "Password":
      return "Use 12 to 128 characters. You’ll stay signed in here. This ends other sessions and requests a lock on those devices."
    case "Devices":
      return "Locking a device signs it out when it next asks. Nothing on it is deleted. A device that is offline shows as waiting until it reconnects."
    case "Clear":
      return "Removes what this phone holds for this account. Your account and synced entries are not touched. You'll need to sign in again to use the journal here. Somna looks first at what would be lost."
    case "Close":
      return "This permanently removes the account, synced journal, practice history and recordings. Older backups can’t restore the account. Each device must reconnect and confirm local removal."
    case "SignOut":
      return "This locks your local journal at once. Unsynced entries and recordings stay in this browser. Somna asks the server to end your session. If the request fails, you can retry on the sign-in screen. Sign back in with the same account to resume sync."
    default:
      return ""
  }
}
