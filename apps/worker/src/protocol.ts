import { Schema } from "effect"
import { AudioFailureReason } from "../../../packages/ai/src/decode.ts"
import type { VoiceInput, VoiceTools } from "../../../packages/ai/src/analysis.ts"

// This protocol is private to the server. No cookies, journal keys, account
// identifiers, filenames supplied by a client or network URLs travel with a job.
export type VoiceJob =
  | { kind: "start", id: string, tools: VoiceTools, input: VoiceInput }
  | { kind: "cancel", id: string }

export const VoiceReply = Schema.Union([
  Schema.Struct({ id: Schema.String, kind: Schema.Literal("ok"), value: Schema.NullOr(Schema.String) }),
  Schema.Struct({ id: Schema.String, kind: Schema.Literal("error"), reason: AudioFailureReason }),
  Schema.Struct({ id: Schema.String, kind: Schema.Literal("cancelled") })
])
export type VoiceReply = typeof VoiceReply.Type
