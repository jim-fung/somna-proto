import { Effect, Schema } from "effect"
import { Command } from "effect/ui"
import { Dream } from "../../domain/Dream.ts"
import { Technique, TrainingItem, TrainingRecord } from "../../../../../packages/domain/src/training.ts"
import { SaveTraining, liveItems, localInput, stamp } from "../Data.ts"

export { liveItems, localInput, stamp }

/** What every tool is given: the account, its eligible dreams and its latest records. */
export const ToolProps = Schema.Struct({
  ownerId: Schema.String,
  dreams: Schema.Array(Dream),
  records: Schema.Array(TrainingRecord)
})
export type ToolProps = typeof ToolProps.Type

/** A new identity for one action, minted with its moment inside a command, never in a transition. */
export class NewAction extends Command.Service<NewAction>()("somna/trainer/NewAction", {
  success: Schema.Struct({ id: Schema.String, at: Schema.Number })
}) {
  static readonly layer = this.toLayer(Effect.succeed(() =>
    Effect.sync(() => ({ id: crypto.randomUUID(), at: Date.now() }))
  ))
}

/** A new action from minted facts: the identity and the moment come with it. */
export const action = (kind: TrainingItem["kind"], technique: Technique, id: string, at: number): TrainingItem => ({
  id,
  kind,
  at,
  updatedAt: at,
  technique
})

/** Records that count: not deleted, not in conflict, and linked only to dreams that still exist. */
export const live = (records: ReadonlyArray<TrainingRecord>, dreams: ReadonlyArray<Dream>): ReadonlyArray<TrainingItem> =>
  liveItems(records, dreams)

/**
 * One write for one action, through the trainer's record command. The caller's
 * message says whether it was saved; a failure keeps the person's input.
 */
const writeItems = (revise: boolean) =>
  <Msg>(ownerId: string, items: ReadonlyArray<TrainingItem>, done: (saved: boolean) => Msg) =>
    SaveTraining.make({ ownerId, items: [...items], resolve: false, revise }).pipe(
      Command.map((result) => done(result._tag === "Saved"))
    )

export const saveItems = writeItems(false)
export const reviseItems = writeItems(true)
export const saveLayer = SaveTraining.layer

/** `03:12` in this device's time zone. */
export const clock = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })

/** Minutes between two instants, at least one. */
export const minutes = (from: number, to: number): number => Math.max(1, Math.round((to - from) / 60_000))

/** A `datetime-local` value as epoch milliseconds, or null when blank or impossible. */
export const fromInput = (value: string): number | null => {
  if (value === "") return null
  const at = new Date(value).getTime()
  return Number.isFinite(at) ? at : null
}

/** Whole minutes, as a person says them. */
export const duration = (min: number): string => (min === 1 ? "1 minute" : `${min} minutes`)
