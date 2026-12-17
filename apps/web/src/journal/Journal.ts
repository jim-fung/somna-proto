import { Context, Effect, Layer, Schema } from "effect"
import {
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
  "unresponsive",
  "closed",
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
  code === "invalid" || code === "conflict" || code === "operation_mismatch" || code === "quota"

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
  readonly list: (ownerId: string) => Effect.Effect<ReadonlyArray<Dream>, JournalFailure>
  readonly save: (ownerId: string, input: SaveInput) => Effect.Effect<Dream, JournalFailure>
  readonly lookup: (ownerId: string, operationId: string) => Effect.Effect<Dream | null, JournalFailure>
}>()("somna/journal/Journal") {
  // Closing the Layer releases the worker; the next action reopens it.
  static readonly layer = Layer.effect(
    Journal,
    Effect.gen(function*() {
      yield* Effect.addFinalizer(() => Effect.promise(() => journal.close()).pipe(Effect.ignore))
      return Journal.of({
        probe: () => attempt(journal.probe),
        list: (ownerId) => attempt(() => journal.list(ownerId)),
        save: (ownerId, input) => attempt(() => journal.save(ownerId, { ...input, tags: [...input.tags] })),
        lookup: (ownerId, operationId) => attempt(() => journal.lookup(ownerId, operationId))
      })
    })
  )
}
