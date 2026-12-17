import { Context, Layer, Option, Schema } from "effect"
import { Selection, type Selection as SelectionValue } from "./messages.ts"

/**
 * The Patterns choices of the signed-in account, in this page's memory only.
 * They survive a visit to a dream and back, reach no storage, and are dropped
 * as soon as another account opens Patterns.
 */
export class PatternsMemory extends Context.Service<PatternsMemory, {
  readonly recall: (ownerId: string) => SelectionValue | null
  readonly remember: (ownerId: string, selection: SelectionValue) => void
}>()("somna/patterns/Memory") {
  static readonly layer = Layer.sync(PatternsMemory, () => {
    let ownerId: string | null = null
    let selection: SelectionValue | null = null
    return PatternsMemory.of({
      recall: (current) => {
        if (ownerId !== current) return null
        const stored = Schema.decodeUnknownOption(Selection)(selection)
        return Option.isSome(stored) ? stored.value : null
      },
      // One account at a time: remembering for a new account forgets the previous one.
      remember: (current, chosen) => {
        ownerId = current
        selection = chosen
      }
    })
  })
}
