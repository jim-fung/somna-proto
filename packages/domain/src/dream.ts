import { Schema } from "effect"

/** Upper bounds for one journal entry. Shared by storage validation and the UI. */
export const DREAM_LIMITS = {
  idMaxLength: 64,
  textMaxLength: 20_000,
  tagMaxLength: 40,
  maxTags: 24,
} as const

/** One journal entry as stored on this device. Times are epoch milliseconds. */
export type Dream = {
  id: string
  text: string
  tags: string[]
  createdAt: number
  updatedAt: number
  revision: number
  voice?: { transcript: string; tone: string; expiresAt: number; approvedAt?: number; scope?: "cloud" | "all"; localOnly?: boolean }
}

/**
 * One save intent. `baseRevision` is 0 to create and the current revision to edit.
 * Repeating an `operationId` returns the entry that the first attempt committed.
 */
export type SaveInput = {
  operationId: string
  id: string
  text: string
  tags: string[]
  createdAt: number
  baseRevision: number
  /** A one-use eligibility check, never the temporary wording itself. */
  preserveApproval?: { approvedAt: number, expiresAt: number }
}

/** An entry after trimming and tag normalization, ready to be stored. */
export type PreparedEntry = {
  text: string
  tags: string[]
}

const OpaqueId = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, DREAM_LIMITS.idMaxLength)))
/** As kept: trimmed and non-empty. */
const Tag = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, DREAM_LIMITS.tagMaxLength)))
/** As sent: untrimmed, and empty or repeated tags are dropped when the entry is prepared. */
const InputTag = Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.tagMaxLength)))
const EntryText = Schema.String.pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.textMaxLength)))
const Tags = Schema.Array(Tag).pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.maxTags)))
const InputTags = Schema.Array(InputTag).pipe(Schema.check(Schema.isMaxLength(DREAM_LIMITS.maxTags)))
const EpochMillis = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))
const Revision = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)))

export const DreamSchema = Schema.Struct({
  id: OpaqueId,
  text: EntryText,
  tags: Tags,
  createdAt: EpochMillis,
  updatedAt: EpochMillis,
  revision: Revision,
  voice: Schema.optionalKey(Schema.Struct({
    transcript: EntryText,
    tone: Schema.String,
    expiresAt: EpochMillis,
    approvedAt: Schema.optionalKey(EpochMillis),
    scope: Schema.optionalKey(Schema.Literals(["cloud", "all"])),
    localOnly: Schema.optionalKey(Schema.Boolean),
  })),
})

export const SaveInputSchema = Schema.Struct({
  operationId: OpaqueId,
  id: OpaqueId,
  text: EntryText,
  tags: InputTags,
  createdAt: EpochMillis,
  baseRevision: Schema.Natural,
  preserveApproval: Schema.optionalKey(Schema.Struct({ approvedAt: EpochMillis, expiresAt: EpochMillis })),
})

export const OwnerIdSchema = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, 128)))

/** Trims each tag and drops empties and repeats, keeping the first order. */
export const normalizeTags = (tags: readonly string[]): string[] => {
  const out: string[] = []
  for (const raw of tags) {
    const tag = raw.trim()
    if (tag !== "" && !out.includes(tag)) out.push(tag)
  }
  return out
}

/** Tags are relationships: each side's additions stay and each side's removals hold. */
export const mergeTags = (base: ReadonlyArray<string>, head: ReadonlyArray<string>, offer: ReadonlyArray<string>): Array<string> => {
  const removed = new Set([...base.filter((tag) => !head.includes(tag)), ...base.filter((tag) => !offer.includes(tag))])
  const merged: Array<string> = []
  for (const tag of [...head, ...offer]) {
    if (!removed.has(tag) && !merged.includes(tag)) merged.push(tag)
  }
  return merged
}

/**
 * The rule for what may be kept: words, tags, or both. Words alone in
 * whitespace are no entry, and neither is an empty tag list. Returns plain
 * arrays so a decoded record can be stored as is.
 */
export const prepareEntry = (entry: { readonly text: string; readonly tags: readonly string[] }): PreparedEntry | null => {
  const text = entry.text.trim()
  const tags = normalizeTags(entry.tags)
  if (text === "" && tags.length === 0) return null
  return { text, tags }
}
