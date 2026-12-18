import { Effect, Schema } from "effect"
import {
  type BackupStatus,
  type PolicyChange as Policy,
  type PolicyPreview,
  type PolicyState,
  type TrashAction,
  type TrashItem
} from "../../../../packages/domain/src/retention.ts"
import * as Client from "./Client.ts"

/** The privacy service didn't answer, or refused. The reason stays out of the message log. */
export class PrivacyFailure extends Schema.TaggedError<PrivacyFailure>()("somna/privacy/Failure", {}) {}

const attempt = <A>(work: () => Promise<A>): Effect.Effect<A, PrivacyFailure> =>
  Effect.tryPromise(work).pipe(Effect.catch(() => Effect.fail(new PrivacyFailure())))

export const loadSettings = (ownerId: string): Effect.Effect<PolicyState, PrivacyFailure> =>
  attempt(() => Client.settings(ownerId))

export const loadBackup = (ownerId: string): Effect.Effect<BackupStatus | null> =>
  navigator.onLine ? attempt(() => Client.backup(ownerId, "status")).pipe(Effect.orElseSucceed(() => null)) : Effect.succeed(null)

export const loadTrash = (ownerId: string): Effect.Effect<ReadonlyArray<TrashItem>, PrivacyFailure> =>
  attempt(() => Client.trashList(ownerId))

export const requestPreview = (ownerId: string, policy: Policy): Effect.Effect<PolicyPreview, PrivacyFailure> =>
  attempt(() => Client.preview(ownerId, policy))

export const applyPolicy = (ownerId: string, preview: PolicyPreview): Effect.Effect<PolicyState, PrivacyFailure> =>
  attempt(() => Client.configure(ownerId, preview))

export const actOnTrash = (ownerId: string, id: string, action: TrashAction): Effect.Effect<void, PrivacyFailure> =>
  attempt(() => Client.trash(ownerId, id, action))

export const createBackup = (ownerId: string): Effect.Effect<BackupStatus, PrivacyFailure> =>
  attempt(() => Client.backup(ownerId, "create"))

export const verifyBackup = (ownerId: string): Effect.Effect<BackupStatus, PrivacyFailure> =>
  attempt(() => Client.backup(ownerId, "verify"))

/** A move names a fresh event; the time is the moment of the request. */
export const trashAction = (): TrashAction => ({ kind: "trash", eventId: crypto.randomUUID(), at: Date.now() })

/** Undo cites the exact trash event the item is under now. */
export const restoreAction = (item: TrashItem): TrashAction => ({
  kind: "restore",
  eventId: item.trash.eventId,
  at: Date.now()
})

export const purgeAction = (item: TrashItem): TrashAction => ({
  kind: "purge",
  eventId: item.trash.eventId,
  at: Date.now()
})

/** Include the local zone so that a deadline is unambiguous when travelling. */
export const localStamp = (epochMillis: number): string =>
  epochMillis > 0 ? new Date(epochMillis).toLocaleString("en-GB", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short"
  }) : ""

export const audioRule = (days: number): string =>
  days === 0 ? "Until you confirm or discard" : `${days} days after its first verified sync`

export const aiRule = (days: number): string => `${days} days after first approval`

export const scopeName = (scope: "cloud" | "all"): string => scope === "cloud" ? "Cloud only" : "Everywhere"

export const countOf = (count: number, one: string, many: string): string => count === 1 ? `1 ${one}` : `${count} ${many}`

export const samePolicy = (a: Policy, b: Policy): boolean =>
  a.audioDays === b.audioDays && a.aiDays === b.aiDays && a.aiScope === b.aiScope && a.backupAudio === b.backupAudio && !!a.applyExisting === !!b.applyExisting

/** The first words of an entry, for a list row. */
export const previewText = (text: string, max = 160): string => {
  const line = text.split("\n").find((part) => part.trim() !== "")?.trim() ?? ""
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}
