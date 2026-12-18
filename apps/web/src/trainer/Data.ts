import { Effect, Schema } from "effect"
import { Command, Query, UiSchema } from "effect/ui"
import { TrainingItem, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { JournalTag, type Dream } from "../domain/Dream.ts"
import { changedLocally } from "../sync/Runtime.ts"
import { checkBinding } from "../sync/Transport.ts"
import { trainingState, writeTraining } from "./Storage.ts"

export async function saveTraining(ownerId: string, items: readonly TrainingItem[], resolve = false) {
  checkBinding(ownerId, new AbortController().signal)
  await writeTraining(ownerId, items, resolve)
  changedLocally(ownerId, "training")
}

export class ListTraining extends Query.Service<ListTraining>()("somna/trainer/List", {
  args: { ownerId: Schema.String, attempt: Schema.Number },
  success: Schema.Array(TrainingRecord),
  error: Schema.Literal("unavailable"),
  staleTime: "30 seconds",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId }) => Effect.tryPromise({
    try: async () => (await trainingState(ownerId)).records,
    catch: () => "unavailable" as const
  })))
}

const Result = UiSchema.TaggedEnum({ Saved: {}, Failed: {} })
export class SaveTraining extends Command.Service<SaveTraining>()("somna/trainer/Save", {
  args: { ownerId: Schema.String, items: Schema.Array(TrainingItem), resolve: Schema.Boolean },
  success: Result,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, items, resolve }) =>
    Effect.tryPromise(() => saveTraining(ownerId, items, resolve)).pipe(
      Effect.match({ onSuccess: () => Result.Saved(), onFailure: () => Result.Failed() })
    )))
}

export const liveItems = (records: readonly TrainingRecord[], dreams: readonly Pick<Dream, "id">[]) => {
  const available = new Set(dreams.map(d => d.id))
  return records.filter(r => !r.conflict && !r.item.deleted && (!r.item.dreamId || available.has(r.item.dreamId)))
    .map(r => r.item)
}

export const stamp = (at: number) => new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
export const localInput = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0,16)
