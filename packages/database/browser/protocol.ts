import { Schema } from "effect"
import { OwnerIdSchema, SaveInputSchema } from "../../domain/src/dream.ts"
import type { JournalErrorCode } from "./errors.ts"

const RequestId = Schema.Int
const OperationId = Schema.String.pipe(Schema.check(Schema.isBetweenLength(1, 64)))

/** Everything the page may ask the database worker to do. Decoded again in the worker. */
export const JournalRequestSchema = Schema.Union([
  Schema.Struct({ id: RequestId, type: Schema.Literal("probe") }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("list"), ownerId: OwnerIdSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("save"), ownerId: OwnerIdSchema, input: SaveInputSchema }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("lookup"), ownerId: OwnerIdSchema, operationId: OperationId }),
  Schema.Struct({ id: RequestId, type: Schema.Literal("close") }),
])

export type JournalRequest = typeof JournalRequestSchema.Type
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never
/** A request before the facade attaches its reply id. */
export type JournalCommand = WithoutId<JournalRequest>

export type JournalResponse =
  | { readonly type: "ready" }
  | { readonly type: "busy" }
  | { readonly type: "failed" }
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly code: JournalErrorCode }
