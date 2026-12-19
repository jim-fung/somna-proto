import { Context, Layer, Option, Schema } from "effect"
import { Selection, type SourceAnchor, type Selection as SelectionValue } from "./messages.ts"

/**
 * The Patterns choices of the signed-in account, in this page's memory only.
 * They survive a visit to a dream and back, reach no storage, and are dropped
 * as soon as another account opens Patterns.
 *
 * Beside the choices, the page keeps where its reader stood: the source that
 * was followed and how far the page was scrolled, so coming back lands on the
 * same cohort, the same source and the same position.
 */
export interface PatternsRecall {
  readonly selection: SelectionValue
  /** The id of the last source followed, when one was. */
  readonly source: SourceAnchor | null
  /** How far the page was scrolled, when it was. */
  readonly top: number | null
}

export class PatternsMemory extends Context.Service<PatternsMemory, {
  readonly recall: (ownerId: string) => PatternsRecall | null
  readonly remember: (ownerId: string, recall: PatternsRecall) => void
}>()("somna/patterns/Memory") {
  static readonly layer = Layer.sync(PatternsMemory, () => {
    let ownerId: string | null = null
    let held: PatternsRecall | null = null
    return PatternsMemory.of({
      recall: (current) => {
        if (ownerId !== current || held === null) return null
        const stored = Schema.decodeUnknownOption(Selection)(held.selection)
        return Option.isSome(stored) ? { ...held, selection: stored.value } : null
      },
      // One account at a time: remembering for a new account forgets the previous one.
      remember: (current, recalled) => {
        ownerId = current
        held = recalled
      }
    })
  })
}
