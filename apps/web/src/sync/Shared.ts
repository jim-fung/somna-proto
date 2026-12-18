import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { Command, Subscription } from "effect/ui"
import {
  ApprovalDecision,
  DownloadPolicy,
  SyncValue,
  type MediaState,
  type SyncRecord,
  type SyncStatus
} from "../../../../packages/domain/src/sync.ts"
import { formatStamp, formatTime } from "../domain/Dream.ts"
import * as Runtime from "./Runtime.ts"

const watched = (ownerId: string): Stream.Stream<SyncStatus> =>
  Stream.callback<SyncStatus>(Effect.fnUntraced(function*(queue) {
    // The runtime sends its current state at once, then every change.
    const stop = Runtime.watch(ownerId, (state) => Queue.offerUnsafe(queue, state))
    yield* Effect.acquireRelease(Effect.void, () => Effect.sync(stop))
    yield* Effect.never
  }))

/**
 * The account's sync state as it changes, as messages. Scoped: the
 * observation ends with the component that lists it, and restarts per owner.
 */
export const syncStates = <Msg>(
  ownerId: string,
  changed: (state: SyncStatus) => Msg
): Subscription.Subscription<Msg> =>
  Subscription.make("sync-status", ownerId, () => Stream.map(watched(ownerId), changed))

export class RetrySync extends Command.Service<RetrySync>()("somna/sync/Retry", {
  args: { ownerId: Schema.String }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId }) => Effect.sync(() => Runtime.retry(ownerId))
  }))
}

export class SetDownloadPolicy extends Command.Service<SetDownloadPolicy>()("somna/sync/SetPolicy", {
  args: { ownerId: Schema.String, policy: DownloadPolicy }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, policy }) => Effect.sync(() => Runtime.setPolicy(ownerId, policy))
  }))
}

/** Asks for a copy of a kept recording's audio on this phone. */
export class DownloadMedia extends Command.Service<DownloadMedia>()("somna/sync/Download", {
  args: { ownerId: Schema.String, id: Schema.String }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id }) => Effect.sync(() => Runtime.download(ownerId, id))
  }))
}

/** Removes this phone's cached copy of a recording. The original is never touched. */
export class EvictMedia extends Command.Service<EvictMedia>()("somna/sync/Evict", {
  args: { ownerId: Schema.String, id: Schema.String }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id }) => Effect.sync(() => Runtime.evict(ownerId, id))
  }))
}

/** Settles a conflict with the value the person chose. */
export class ResolveSync extends Command.Service<ResolveSync>()("somna/sync/Resolve", {
  args: { ownerId: Schema.String, id: Schema.String, version: Schema.Number, value: SyncValue }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    return ({ ownerId, id, version, value }) => Effect.sync(() => Runtime.resolve(ownerId, id, version, value))
  }))
}

export class DecideApproval extends Command.Service<DecideApproval>()("somna/sync/DecideApproval", {
  args: { owner: Schema.String, shown: ApprovalDecision, useCurrent: Schema.Boolean }
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ owner, shown, useCurrent }) =>
    Effect.sync(() => Runtime.decideApproval(owner, shown, useCurrent))))
}

export const syncCommandLayers = Layer.mergeAll(
  DecideApproval.layer,
  RetrySync.layer,
  SetDownloadPolicy.layer,
  DownloadMedia.layer,
  EvictMedia.layer,
  ResolveSync.layer
)

export type Tone = "ok" | "wait" | "off" | "bad"

/**
 * One honest line about where sync stands. A pass says only that this
 * phone has nothing waiting; it never speaks for another device.
 */
export const describePhase = (state: SyncStatus): { readonly tone: Tone; readonly text: string } => {
  if (state.clockUncertain && state.phase !== "auth") return { tone: "wait", text: "Device time changed. Reconnect to check expiry and show suggestions." }
  switch (state.phase) {
    case "checking":
      return { tone: "wait", text: state.transferring || state.pending ? "Synchronizing…" : "Checking for changes…" }
    case "offline":
      return {
        tone: "off",
        text: state.pending > 0
          ? `Offline. ${countChanges(state.pending)} made here ${state.pending === 1 ? "waits" : "wait"} on this phone.`
          : "Offline · Changes will sync when connected."
      }
    case "auth":
      return { tone: "bad", text: state.pending
        ? `Session ended · ${countChanges(state.pending)} waiting to sync`
        : "Session ended · Sync paused" }
    case "failed":
      return {
        tone: "bad",
        text: state.message === "" ? "Sync stopped. Check local storage before retrying." : state.message
      }
    default:
      if (state.decisions?.length) return { tone: "wait", text: "Retention changed · Choose in Settings" }
      if (state.conflicts.length) return { tone: "wait", text: "Conflicting edits · Review in Settings" }
      return {
        tone: "ok",
        text: state.pending > 0
          ? `Sending ${countChanges(state.pending)}…`
          : state.lastChecked === 0
          ? "Checking sync…"
          : state.media.some((m) => !m.ready && !m.expired)
          ? "Journal synced · Audio pending"
          : `Synced at ${formatWhen(state.lastChecked)}`
      }
  }
}

/** The detail under the status line: what waits, when it was last checked, what is moving. */
export const describeDetail = (state: SyncStatus): string =>
  [
    state.pending > 0 ? `${countChanges(state.pending)} made on this phone ${state.pending === 1 ? "is" : "are"} still waiting.` : "",
    state.lastChecked === 0 ? "Not checked yet." : `Last checked ${formatWhen(state.lastChecked)}.`,
    state.transferring === "" ? "" : "Transferring audio…"
  ].filter((part) => part !== "").join(" ")

export const countChanges = (count: number): string => count === 1 ? "1 change" : `${count} changes`

export const countConflicts = (count: number): string => count === 1 ? "1 change needs your decision" : `${count} changes need your decision`

/** `17:02` today, else `17 December · 05:12`. Empty when there is no time. */
export const formatWhen = (epochMillis: number): string => {
  if (!(epochMillis > 0)) return ""
  const then = new Date(epochMillis)
  const now = new Date()
  const today = then.getFullYear() === now.getFullYear() && then.getMonth() === now.getMonth() &&
    then.getDate() === now.getDate()
  return today ? formatTime(epochMillis) : formatStamp(epochMillis)
}

export const formatBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B`
  : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB`
  : `${(bytes / (1024 * 1024)).toFixed(1)} MB`

export interface MediaView {
  readonly tone: Tone
  readonly text: string
  readonly canDownload: boolean
  readonly canRemove: boolean
}

/** What is true about one recording's audio on this phone, and what may be done about it. */
export const describeMedia = (media: MediaState, transferring: string): MediaView => {
  if (media.expired) return {
    tone: "off", text: media.original && media.local
      ? "Cloud copy expired · Original kept on this device"
      : "Cloud audio expired · Check the recording device",
    canDownload: false, canRemove: false
  }
  if (transferring === media.id) {
    return { tone: "wait", text: media.original ? "Uploading audio…" : "Downloading audio…", canDownload: false, canRemove: false }
  }
  if (!media.ready) return { tone: "wait", text: media.local ? "Saved here · Audio upload pending" : "Audio pending on another device", canDownload: false, canRemove: false }
  const until = media.expiresAt ? " · Cloud until " + new Date(media.expiresAt).toLocaleString(undefined, {
    dateStyle: "medium", timeStyle: "long"
  }) : ""
  if (media.local) return { tone: "ok", text: (media.original ? "Original on this device · Synced" : "Downloaded · Available offline") + until, canDownload: false, canRemove: !media.original }
  if (media.lowSpace) return {
    tone: "off", text: "Low storage · Free space and retry, or listen online from Review & Wipe.",
    canDownload: true, canRemove: media.received !== undefined
  }
  if (media.received !== undefined) return {
    tone: "wait", text: `Download paused · ${formatBytes(media.received)} of ${formatBytes(media.bytes)}` + until,
    canDownload: true, canRemove: true
  }
  if (media.excluded) {
    return {
      tone: "off",
      text: "Removed from this device · Available to download again",
      canDownload: true,
      canRemove: false
    }
  }
  return { tone: "off", text: "Synced · Download to listen offline" + until, canDownload: true, canRemove: false }
}

/** The value a record holds now, apart from its alternatives. */
export const valueOf = (record: SyncRecord): SyncValue => ({
  dream: record.dream,
  recording: record.recording,
  wiped: record.wiped
})

/** A chosen value, never carrying a recording past a wipe. */
export const withoutResurrecting = (value: SyncValue, wiped: boolean): SyncValue =>
  wiped ? { ...value, wiped: true, recording: null } : value

/** The words a value carries: a dream's text, or a kept recording's notes. */
export const textOf = (value: SyncValue): string =>
  value.dream !== null ? value.dream.text : value.recording !== null ? value.recording.notes : ""

export const tagsOf = (value: SyncValue): ReadonlyArray<string> =>
  value.dream !== null ? value.dream.tags : value.recording !== null ? value.recording.tags : []

export type ConflictKind = "dream" | "notes" | "none"

export const kindOf = (value: SyncValue): ConflictKind =>
  value.dream !== null ? "dream" : value.recording !== null ? "notes" : "none"
