import { Effect, Queue, Schema, Stream } from "effect"
import { Command, Subscription } from "effect/ui"
import { JournalTag } from "../domain/Dream.ts"
import { startReminders } from "../trainer/timing/background-runtime.ts"
import { activate, changed } from "./Runtime.ts"

export class RefreshJournal extends Command.Service<RefreshJournal>()("somna/sync/Refresh", {
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.void))
}

export const SyncMessage = Schema.Literal("Changed")

/** One subscription with the private account's lifetime. Navigation between
 * the logbook, capture and settings never owns or tears down a transfer. */
export const syncSession = (owner: string, session: string) =>
  Subscription.make("sync-session", [owner, session] as const, () =>
    Stream.callback<"Changed">(Effect.fnUntraced(function*(queue) {
      yield* Effect.acquireRelease(Effect.sync(() => startReminders(owner)), (end) => Effect.sync(end))
      yield* Effect.acquireRelease(Effect.sync(() => activate(owner)), (end) => Effect.sync(end))
      yield* Effect.acquireRelease(Effect.sync(() => changed(owner, () => {
        Queue.offerUnsafe(queue, "Changed" as const)
      })), (end) => Effect.sync(end))
      yield* Effect.never
    })))

export const onReplicaChange = <M>(owner: string, id: string | null, message: M) =>
  Subscription.make("replica-change", [owner, id] as const, () =>
    Stream.callback<M>(Effect.fnUntraced(function*(queue) {
      yield* Effect.acquireRelease(Effect.sync(() => changed(owner, (ids) => {
        if (id === null || ids.includes(id)) Queue.offerUnsafe(queue, message)
      })), (end) => Effect.sync(end))
      yield* Effect.never
    })))
