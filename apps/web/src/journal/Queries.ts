import { TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { Effect, Layer, Schema } from "effect"
import { DREAM_PAGE_SIZE, DreamTime } from "../../../../packages/database/browser/index.ts"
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
const viewTagIds = (view: ReturnType<typeof tagView>, dreams: readonly Dream[]): readonly DreamTags[] => {
  return dreams.map((dream) => ({
    id: dream.id,
    tags: dream.tags.flatMap((name) => {
      const [key] = view.keys([name])
      const [label] = view.labels([name])
      return key === undefined ? [] : [{ name, key, label: label ?? key }]
    })
  }))
}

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

/** Sleep grouping only needs chronology, even when opened from a single entry. */
export class DreamTimes extends Query.Service<DreamTimes>()("somna/journal/Times", {
  args: { ownerId: Schema.String },
  success: Schema.Array(DreamTime),
  error: JournalFailure,
  staleTime: "30 seconds",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId }) => journal.times(ownerId).pipe(Effect.map(times => times.rows))
  }))
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
const localDate = (time: number) => {
  const date = new Date(time)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-")
}

/** Only an explicit text search scans content. Keep matching IDs, never a plaintext index. */
export class JournalPage extends Query.Service<JournalPage>()("somna/journal/Page", {
  args: { ownerId: Schema.String, attempt: Schema.Number, pendingIds: Schema.Array(Schema.String), words: Schema.String, day: Schema.String, page: Schema.Number },
  success: Schema.Struct({
    rows: Schema.Array(Dream), total: Schema.Number, count: Schema.Number, page: Schema.Number, pages: Schema.Number
  }),
  error: JournalFailure,
  staleTime: 0,
  idleTimeToLive: 0,
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId, pendingIds, words, day, page }) => Effect.gen(function*() {
      const terms = fold(words).split(/\s+/).filter(Boolean)
      // A commit can reach disk before its reply reaches the writer. Keep
      // those IDs out of page boundaries and totals until acknowledged.
      const provisional = new Set(pendingIds)
      const filtering = day !== "" || terms.length > 0 || provisional.size > 0
      const index = yield* journal.times(ownerId, filtering ? undefined : page)
      const times = provisional.size ? index.rows.filter(d => !provisional.has(d.id)) : index.rows
      const total = index.total - (index.rows.length - times.length)
      const candidates = times.filter(d => !day || localDate(d.createdAt) === day).map(d => d.id)
      const view = yield* Effect.tryPromise(() => readTagView(ownerId, [])).pipe(Effect.catch(() => Effect.succeed(null)))
      const read = (ids: string[]) => journal.list(ownerId, ids).pipe(
        Effect.map(rows => view ? rows.map(d => ({ ...d, tags: view.labels(d.tags) })) : rows)
      )
      const matches = terms.length ? [] : candidates
      if (terms.length) {
        for (let i = 0; i < candidates.length; i += DREAM_PAGE_SIZE) {
          const batch = yield* read(candidates.slice(i, i + DREAM_PAGE_SIZE))
          for (const dream of batch) {
            const text = fold([dream.text, dream.voice?.transcript, dream.voice?.tone, ...dream.tags].join(" "))
            if (terms.every(term => text.includes(term))) matches.push(dream.id)
          }
        }
      }
      const count = filtering ? matches.length : total
      const pages = Math.ceil(count / DREAM_PAGE_SIZE)
      const current = Math.max(0, Math.min(page, pages - 1))
      const offset = filtering ? current * DREAM_PAGE_SIZE : 0
      const ids = matches.slice(offset, offset + DREAM_PAGE_SIZE)
      const rows = ids.length ? yield* read(ids) : []
      return { rows, total, count, page: current, pages }
    })
  }))
}

/** Read the selected entry through the same active-entry and expiry filters as a page. */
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
      journal.list(ownerId, [id]).pipe(
        Effect.flatMap(d => viewDreams(ownerId, d)),
        Effect.flatMap((dreams) => {
          const dream = dreams.find((entry) => entry.id === id)
          return dream === undefined ? Effect.fail(new DreamNotFound()) : Effect.succeed(dream)
        })
      )
  }))
}

// Do not substitute raw tag names if the catalogue read fails. All views
// must use the same local transaction and the same mapping for renamed tags.
const Snapshot = Schema.Struct({
  dreams: Schema.Array(Dream), tags: Schema.Array(DreamTags), records: Schema.Array(TrainingRecord),
  revision: Schema.Number, generation: Schema.Number, attempt: Schema.Number
})
export type Snapshot = typeof Snapshot.Type

export class ReadPatterns extends Query.Service<ReadPatterns>()("somna/journal/Patterns", {
  args: { ownerId: Schema.String, attempt: Schema.Number },
  success: Snapshot,
  error: JournalFailure,
  staleTime: 0,
  idleTimeToLive: 0,
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId, attempt }) => journal.patterns(ownerId).pipe(Effect.map(snapshot => {
      const view = tagView(snapshot.records, snapshot.dreams)
      return {
        ...snapshot, attempt, tags: viewTagIds(view, snapshot.dreams),
        dreams: snapshot.dreams.map(d => ({ ...d, tags: view.labels(d.tags) }))
      }
    }))
  }))
}

export const journalLayers = Layer.mergeAll(
  ProbeJournal.layer, ListDreams.layer, ReadPatterns.layer, DreamTimes.layer, JournalPage.layer, GetDream.layer
).pipe(
  Layer.provide(Journal.layer)
)
