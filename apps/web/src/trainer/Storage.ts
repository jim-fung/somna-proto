/**
 * The trainer collection, kept in the journal database on this phone. Every
 * change is saved here first and queued for the server per item; the sync
 * runtime sends what is pending and hands back what the server answers.
 * A rejected promise means nothing was saved.
 */
import type { TrainingEdit, TrainingItem, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { request } from "../../../../packages/database/browser/connection.ts"

export interface TrainingState {
  /** The collection as this phone holds it, local changes included. A cleared item is not part of it. */
  readonly records: ReadonlyArray<TrainingRecord>
  /** What still has to be sent. Each entry keeps its operation id until its content changes. */
  readonly pending: ReadonlyArray<TrainingEdit>
}

/** A snapshot applies many items in one commit. */
const RECEIVE_TIMEOUT_MS = 30_000

/** The collection as this phone holds it, and what still has to be sent. */
export const trainingState = (ownerId: string): Promise<TrainingState> =>
  request({ type: "training-state", ownerId }, RECEIVE_TIMEOUT_MS) as Promise<TrainingState>

/**
 * Saves every item on this phone in one transaction and queues each of it.
 * `resolve` marks the write as the person's own choice in a conflict.
 */
export const writeTraining = async (ownerId: string, items: readonly TrainingItem[], resolve = false): Promise<void> => {
  await request({ type: "training-write", ownerId, items: [...items], ...(resolve ? { resolve } : {}) })
}

/**
 * Applies the server's answer to one sent edit (`operationId` given) or a full
 * snapshot. An item with an edit still waiting keeps its local content.
 * Answers whether anything the page shows is different now.
 */
export const receiveTraining = async (
  ownerId: string,
  records: readonly TrainingRecord[],
  operationId?: string,
): Promise<boolean> => {
  const changed = (await request(
    { type: "training-receive", ownerId, records: [...records], ...(operationId === undefined ? {} : { operationId }) },
    RECEIVE_TIMEOUT_MS,
  )) as boolean
  return changed === true
}
