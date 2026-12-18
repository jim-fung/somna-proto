import { Schema } from "effect"
import type { Dream } from "./dream.ts"

export const VoiceLanguage = Schema.Literals(["auto", "en", "nl"])
export type VoiceLanguage = typeof VoiceLanguage.Type

/** A review choice is attached to one transcript and is never itself an approval. */
export const ReviewChoices = Schema.Struct({
  edited: Schema.Boolean,
  permanent: Schema.Boolean,
  days: Schema.Literals([7, 30, 90]),
  scope: Schema.Literals(["cloud", "all"]),
  policyRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
})
export type ReviewChoices = typeof ReviewChoices.Type

/** Only explicit live transcription may transmit sound before Keep. */
export const VoiceItem = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.Number,
  mime: Schema.String,
  durationMs: Schema.Number,
  /** Elapsed time and actual decoded audio can differ after an interruption. */
  playableMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  chunks: Schema.Number,
  bytes: Schema.Number,
  revision: Schema.Number,
  state: Schema.Literals(["draft", "kept"]),
  interrupted: Schema.Boolean,
  tags: Schema.Array(Schema.String),
  notes: Schema.String,
  transcript: Schema.String,
  tone: Schema.String,
  toneApproved: Schema.Boolean,
  analysisUntil: Schema.optionalKey(Schema.Number),
  review: Schema.optionalKey(ReviewChoices)
})
export type VoiceItem = typeof VoiceItem.Type

export type VoicePatch = Partial<Pick<VoiceItem,
  "durationMs" | "playableMs" | "interrupted" | "tags" | "notes" | "transcript" | "tone" | "toneApproved" | "analysisUntil" | "review"
>>
export type VoiceStart = Pick<VoiceItem, "id" | "createdAt" | "mime" | "tags"> & { readonly live?: boolean }

/** Approved machine-derived fields have a separate lifetime from personal notes. */
export const VoiceApproval = Schema.Struct({
  transcript: Schema.String,
  tone: Schema.String,
  days: Schema.Literals([7, 30, 90]),
  scope: Schema.optionalKey(Schema.Literals(["cloud", "all"])),
  policyRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})
export type VoiceApproval = typeof VoiceApproval.Type

/** One local writer. Sequence numbers start at zero. New recordings start as interrupted drafts. */
export interface VoiceService {
  begin(ownerId: string, start: VoiceStart): Promise<VoiceItem>
  append(ownerId: string, id: string, sequence: number, data: Uint8Array, durationMs: number): Promise<VoiceItem>
  update(ownerId: string, id: string, patch: VoicePatch, expectedRevision: number): Promise<VoiceItem>
  keep(ownerId: string, id: string, expectedRevision: number, playableMs?: number): Promise<VoiceItem>
  list(ownerId: string): Promise<ReadonlyArray<VoiceItem>>
  get(ownerId: string, id: string): Promise<VoiceItem | null>
  audio(ownerId: string, id: string): Promise<Blob>
  /** Commit approved words/tags and remove the audio in one transaction. Replays return the original result. */
  confirm(ownerId: string, id: string, expectedRevision: number, operationId: string, text: string, tags: ReadonlyArray<string>, approval?: VoiceApproval, moveToTrash?: boolean): Promise<Dream>
  /** Explicit, irreversible discard. Never use as a fallback for a failed confirmation. */
  discard(ownerId: string, id: string, expectedRevision: number): Promise<void>
}
