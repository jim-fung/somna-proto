import { Effect, Layer, Schema } from "effect"
import { tagView } from "../tags/Catalogue.ts"
import { trainingState } from "../trainer/Storage.ts"
import { Query } from "effect/ui"
import { Dream, JournalTag } from "../domain/Dream.ts"
import { Journal, JournalFailure } from "./Journal.ts"

// Resolve the catalogue at read time. Old dream versions keep their original keys.
// A temporarily unreadable catalogue must never hide a saved entry.
const readTagView = async (ownerId: string, dreams: readonly Dream[]) =>
  tagView((await trainingState(ownerId)).records, dreams)

const viewDreams = (ownerId: string, dreams: readonly Dream[]) => Effect.tryPromise(async () => {
  const view = await readTagView(ownerId, dreams)
  return dreams.map(d => ({ ...d, tags: view.labels(d.tags) }))
}).pipe(Effect.catch(() => Effect.succeed(dreams)))

/**
 * One tag as it sits on a dream, with its identity. `name` is what was
 * stored; `key` never changes, through a rename or a merge; `label` is what
 * the tag is called now.
 */
export const DreamTag = Schema.Struct({ name: Schema.String, key: Schema.String, label: Schema.String })
export type DreamTag = typeof DreamTag.Type

export const DreamTags = Schema.Struct({ id: Schema.String, tags: Schema.Array(DreamTag) })
export type DreamTags = typeof DreamTags.Type

// Aligned per stored tag, so a count can be followed from a key to its label
// whatever the catalogue says today.
const viewTagIds = async (ownerId: string, dreams: readonly Dream[]): Promise<readonly DreamTags[]> => {
  const view = await readTagView(ownerId, dreams)
  return dreams.map((dream) => ({
    id: dream.id,
    tags: dream.tags.flatMap((name) => {
      const [key] = view.keys([name])
      const [label] = view.labels([name])
      return key === undefined ? [] : [{ name, key, label: label ?? key }]
    })
  }))
}

// With no catalogue to read, a tag is its own key and label.
const identityTags = (dreams: readonly Dream[]): readonly DreamTags[] =>
  dreams.map((dream) => ({ id: dream.id, tags: dream.tags.map((name) => ({ name, key: name, label: name })) }))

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
    return ({ ownerId }) => journal.list(ownerId).pipe(Effect.flatMap(d => viewDreams(ownerId, d)))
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
        Effect.flatMap(d => viewDreams(ownerId, d)),
        Effect.flatMap((dreams) => {
          const dream = dreams.find((entry) => entry.id === id)
          return dream === undefined ? Effect.fail(new DreamNotFound()) : Effect.succeed(dream)
        })
      )
  }))
}

/**
 * The account's entries, each with the identity of its tags: the name as
 * stored, a key that survives renames and merges, and the current label. A
 * page that remembers a choice keeps the key and shows the label.
 */
export class ListDreamTags extends Query.Service<ListDreamTags>()("somna/journal/Tags", {
  args: { ownerId: Schema.String, attempt: Schema.Number },
  success: Schema.Array(DreamTags),
  error: JournalFailure,
  staleTime: "30 seconds",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId }) =>
      journal.list(ownerId).pipe(
        Effect.flatMap((dreams) =>
          Effect.tryPromise(() => viewTagIds(ownerId, dreams)).pipe(
            Effect.catch(() => Effect.succeed(identityTags(dreams)))
          ))
      )
  }))
}

export const journalLayers = Layer.mergeAll(ProbeJournal.layer, ListDreams.layer, ListDreamTags.layer, GetDream.layer).pipe(
  Layer.provide(Journal.layer)
)
