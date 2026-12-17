import { Effect, Layer, Schema } from "effect"
import { Query } from "effect/ui"
import { Dream, JournalTag } from "../domain/Dream.ts"
import { Journal, JournalFailure } from "./Journal.ts"

export class DreamNotFound extends Schema.TaggedError<DreamNotFound>()("somna/journal/NotFound", {}) {}

/** Whether the device storage opened and answered a read-back probe. */
export class ProbeJournal extends Query.Service<ProbeJournal>()("somna/journal/Probe", {
  args: { ownerId: Schema.String },
  success: Schema.Boolean,
  error: JournalFailure,
  staleTime: "5 minutes",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId }) => journal.probe(ownerId).pipe(Effect.as(true))
  }))
}

/**
 * The account's entries, newest first. `attempt` lets a failed read be
 * tried again without pretending the journal is empty.
 */
export class ListDreams extends Query.Service<ListDreams>()("somna/journal/List", {
  args: { ownerId: Schema.String, attempt: Schema.Number },
  success: Schema.Array(Dream),
  error: JournalFailure,
  staleTime: "30 seconds",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId }) => journal.list(ownerId)
  }))
}

/** One entry, read from the same list so the two can never disagree. */
export class GetDream extends Query.Service<GetDream>()("somna/journal/Get", {
  args: { ownerId: Schema.String, id: Schema.String, attempt: Schema.Number },
  success: Dream,
  error: Schema.Union([DreamNotFound, JournalFailure]),
  staleTime: "30 seconds",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId, id }) =>
      journal.list(ownerId).pipe(
        Effect.flatMap((dreams) => {
          const dream = dreams.find((entry) => entry.id === id)
          return dream === undefined ? Effect.fail(new DreamNotFound()) : Effect.succeed(dream)
        })
      )
  }))
}

export const journalLayers = Layer.mergeAll(ProbeJournal.layer, ListDreams.layer, GetDream.layer).pipe(
  Layer.provide(Journal.layer)
)
