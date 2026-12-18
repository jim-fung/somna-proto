import { Context, Effect, Layer, Schema } from "effect"
import { localChange } from "../sync/Runtime.ts"
import {
  type Chronology,
  isJournalErrorCode,
  journal
} from "../../../../packages/database/browser/index.ts"
import type { Dream, SaveInput } from "../domain/Dream.ts"

/** The codes the device storage reports. None carries entry text. */
export const JournalCode = Schema.Literals([
  "invalid",
  "conflict",
  "operation_mismatch",
  "busy",
  "unavailable",
  "quota",
  "key_missing",
  "unresponsive",
  "closed",
  "cleanup_pending",
  "storage"
])
export type JournalCode = typeof JournalCode.Type

export class JournalFailure extends Schema.TaggedError<JournalFailure>()("somna/journal/Failure", {
  code: JournalCode
}) {}

const codeOf = (error: unknown): JournalCode =>
  typeof error === "object" && error !== null && "code" in error && isJournalErrorCode(error.code)
    ? error.code
    : "unavailable"

/**
 * Whether a failed save certainly did not commit. A definite rejection keeps
 * the editable input; any other failure may have committed after a lost
 * reply, so the operation is looked up before it is ever retried.
 */
export const certainlyNotCommitted = (code: JournalCode): boolean =>
  code === "invalid" || code === "conflict" || code === "operation_mismatch" || code === "quota" || code === "key_missing"

/** What a failure of the device storage means to a person. */
export const describeCode = (code: JournalCode): string => {
  switch (code) {
    case "conflict":
      return "This entry changed since it was opened. Your words are still here."
    case "operation_mismatch":
      return "This save was already used for a different entry. Your words are still here."
    case "busy":
      return "Storage is in use in another tab or window."
    case "quota":
      return "On-device storage is full. Free some space, then try again."
    case "unresponsive":
      return "On-device storage did not answer in time."
    case "unavailable":
      return "On-device storage is not available on this phone."
    case "key_missing":
      return "This browser can’t unlock its local copy. Try reopening Somna. Check synced dreams on another device before using Clear this phone in Settings. Unsynced entries can’t be recovered without the original key."
    case "invalid":
      return "This entry could not be accepted."
    default:
      return "On-device storage failed."
  }
}

const failure = (error: unknown) => new JournalFailure({ code: codeOf(error) })

const attempt = <A>(work: () => Promise<A>): Effect.Effect<A, JournalFailure> =>
  Effect.tryPromise({ try: work, catch: failure })

/**
 * The journal on this device, through the storage worker's `journal`
 * facade. Every method returns a typed failure; a rejection never carries
 * entry text, so nothing here echoes one.
 */
export class Journal extends Context.Service<Journal, {
  readonly probe: (ownerId: string) => Effect.Effect<void, JournalFailure>
  readonly patterns: (ownerId: string) => Effect.Effect<Awaited<ReturnType<typeof journal.patterns>>, JournalFailure>
  readonly times: (ownerId: string, page?: number) => Effect.Effect<Chronology, JournalFailure>
  readonly list: (ownerId: string, ids?: readonly string[]) => Effect.Effect<ReadonlyArray<Dream>, JournalFailure>
  readonly save: (ownerId: string, input: SaveInput) => Effect.Effect<Dream, JournalFailure>
  readonly lookup: (ownerId: string, operationId: string) => Effect.Effect<Dream | null, JournalFailure>
}>()("somna/journal/Journal") {
  // The worker connection belongs to the page, not to a Layer: leaving a
  // screen must never close it under the next screen's read.
  static readonly layer = Layer.succeed(
    Journal,
    Journal.of({
      probe: (ownerId) => attempt(() => journal.probe(ownerId)),
      patterns: ownerId => attempt(() => journal.patterns(ownerId)),
      times: (ownerId, page) => attempt(() => journal.times(ownerId, page)),
      list: (ownerId, ids) => attempt(() => journal.list(ownerId, ids)),
      save: (ownerId, input) => attempt(() => journal.save(ownerId, { ...input, tags: [...input.tags] })).pipe(
        Effect.tap(() => Effect.sync(() => localChange(ownerId, input.id)))
      ),
      lookup: (ownerId, operationId) => attempt(() => journal.lookup(ownerId, operationId))
    })
  )
}
