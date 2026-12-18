import { Schema } from "effect"

export const DAY_MS = 86_400_000
export const TRASH_MS = 30 * DAY_MS
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
const Id = Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/))
export const Scope = Schema.Literals(["cloud", "all"])
export const Policy = Schema.Struct({
  audioDays: Schema.Literals([0, 7, 30, 90]),
  aiDays: Schema.Literals([7, 30, 90]),
  aiScope: Scope,
  backupAudio: Schema.Boolean
})
export type Policy = typeof Policy.Type
export const defaultPolicy: Policy = { audioDays: 0, aiDays: 30, aiScope: "cloud", backupAudio: false }
// The decision to update prior approvals belongs to one preview, never to the saved defaults.
export const PolicyChange = Schema.Struct({ ...Policy.fields, applyExisting: Schema.optionalKey(Schema.Boolean) })
export type PolicyChange = typeof PolicyChange.Type
export const PolicyState = Schema.Struct({ revision: Count, policy: Policy })
export type PolicyState = typeof PolicyState.Type
export const defaultSettings: PolicyState = { revision: 0, policy: defaultPolicy }
// Device-local dates let people identify affected entries without sending
// their journal words, tags or recordings through the settings endpoint.
export const ExpiryImpact = Schema.Struct({
  id: Schema.optionalKey(Id),
  kind: Schema.Literals(["audio", "cloud", "all"]),
  createdAt: Count, expiresAt: Count, due: Schema.Boolean, lastField: Schema.Boolean
})
export type ExpiryImpact = typeof ExpiryImpact.Type
export const PolicyPreview = Schema.Struct({
  revision: Count, policy: PolicyChange, token: Schema.String.check(Schema.isBetweenLength(1, 512)),
  audioCount: Count, aiCount: Count, audioDue: Count, aiDue: Count, nextAudioAt: Count, nextAiAt: Count,
  impacts: Schema.Array(ExpiryImpact), impactCount: Count, lastFieldsDue: Count
})
export type PolicyPreview = typeof PolicyPreview.Type

export const TrashEvent = Schema.Struct({ eventId: Id, deletedAt: Count, purgeAt: Count })
export type TrashEvent = typeof TrashEvent.Type
export const TrashAction = Schema.Struct({
  kind: Schema.Literals(["trash", "restore", "purge"]), eventId: Id, at: Count,
  // The event and its resolution may both happen before the first network contact.
  unpublished: Schema.optionalKey(Schema.Boolean),
  // Older clients also queued purge actions automatically from their local clock.
  confirmed: Schema.optionalKey(Schema.Boolean)
})
export type TrashAction = typeof TrashAction.Type
export const TrashItem = Schema.Struct({
  id: Id, text: Schema.String, tags: Schema.Array(Schema.String), createdAt: Count, trash: TrashEvent
})
export type TrashItem = typeof TrashItem.Type
export const Lifecycle = Schema.Struct({
  trash: Schema.optionalKey(TrashEvent), purged: Schema.optionalKey(Schema.Boolean),
  audioExpired: Schema.optionalKey(Schema.Boolean), audioExpiresAt: Schema.optionalKey(Count),
  aiExpired: Schema.optionalKey(Schema.Boolean), aiScope: Schema.optionalKey(Scope)
})
export type Lifecycle = typeof Lifecycle.Type

export const BackupStatus = Schema.Struct({
  state: Schema.Literals(["none", "ready", "pending", "blocked"]),
  savedAt: Count, dreams: Count, recordings: Count, verified: Schema.Boolean
})
export type BackupStatus = typeof BackupStatus.Type
