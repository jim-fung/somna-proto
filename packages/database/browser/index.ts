/**
 * Local journal for the page. Every call reaches the database worker at
 * /db-worker.js, which owns the on-device Turso database; nothing is kept in
 * memory here, so a rejected promise means the entry was not confirmed.
 */
import type { Dream, SaveInput } from "../../domain/src/dream.ts"
import { JournalError, isJournalErrorCode, type JournalErrorCode } from "./errors.ts"
import { CALL_TIMEOUT_MS, release, request } from "./connection.ts"
import type { NoteDraft, NoteDraftRow } from "./protocol.ts"

export { DreamTime, DREAM_PAGE_SIZE, type Chronology, NoteDraftRow, type NoteDraft } from "./protocol.ts"
export type { Dream, SaveInput }
export { JournalError, isJournalErrorCode }
export type { JournalErrorCode }

async function save(ownerId: string, input: SaveInput): Promise<Dream> {
  try {
    return (await request({ type: "save", ownerId, input })) as Dream
  } catch (error) {
    const code = error instanceof JournalError ? error.code : "storage"
    throw new JournalError(code, input.operationId)
  }
}

/** On-device journal. `probe` must succeed before a save is offered as available. */
export const journal = Object.freeze({
  probe: async (ownerId: string): Promise<void> => {
    await request({ type: "probe", ownerId })
  },
  patterns: async (ownerId: string) =>
    (await request({ type: "patterns", ownerId }, 30_000)) as import("./protocol.ts").PatternSnapshot,
  list: async (ownerId: string, ids?: readonly string[]): Promise<Dream[]> =>
    (await request({ type: "list", ownerId, ...(ids ? { ids } : {}) })) as Dream[],
  times: async (ownerId: string, page?: number) =>
    (await request({ type: "times", ownerId, ...(page !== undefined ? { page } : {}) })) as import("./protocol.ts").Chronology,
  save,
  lookup: async (ownerId: string, operationId: string): Promise<Dream | null> =>
    (await request({ type: "lookup", ownerId, operationId })) as Dream | null,
  clearPreview: async (ownerId: string) =>
    (await request({ type: "clear-preview", ownerId })) as import("./store.ts").ClearPreview,
  /**
   * Removes everything of one account from this phone, recordings and keys
   * included. Other accounts are not touched. Rejects with `cleanup_pending`
   * when a key could not be removed: the rows are gone by then, so call again.
   */
  clear: async (ownerId: string, token?: string): Promise<void> => {
    await request({ type: "clear", ownerId, ...(token === undefined ? {} : { token }) }, 30_000)
  },
  close: async (): Promise<void> => {
    await release()
  },
})

/**
 * Unsaved note drafts of the explore sections, on this phone only. A rejected
 * promise means the draft was not confirmed; the caller keeps the words in
 * memory either way. Nothing here is queued or sent anywhere.
 */
export const drafts = Object.freeze({
  list: async (ownerId: string, dreamId: string): Promise<ReadonlyArray<NoteDraftRow>> =>
    (await request({ type: "draft-list", ownerId, dreamId })) as ReadonlyArray<NoteDraftRow>,
  put: async (ownerId: string, dreamId: string, key: string, draft: NoteDraft): Promise<void> => {
    await request({ type: "draft-put", ownerId, dreamId, key, draft })
  },
  clear: async (ownerId: string, dreamId: string, key: string): Promise<void> => {
    await request({ type: "draft-clear", ownerId, dreamId, key })
  },
})
