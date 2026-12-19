/**
 * Unsaved note drafts of the explore sections, kept on this phone across an
 * offline restart. A draft is written through the journal worker into the
 * same database as the notes themselves and sealed with the account's own
 * key, one record per dream and canonical note key. Records never leave this
 * phone: nothing reads them but the section that wrote them, and nothing is
 * queued or sent.
 *
 * Writing is best effort and never rejects: a draft that cannot be written or
 * cleared is kept in memory, and editing, saving and removing go on
 * regardless. A write that fails is reported to `onDraftWrite`, so the
 * section can say so. Words reach the phone a moment after they change and
 * whenever the page is hidden, so a restart loses at most that moment.
 */
import { Schema } from "effect"
import { drafts, type NoteDraft, type NoteDraftRow } from "../../../../packages/database/browser/index.ts"
import { WakingFeeling } from "../../../../packages/domain/src/notes.ts"

/** How long typing may settle before the draft is written. */
const SETTLE_MS = 400

/** The stamp as the section froze it, with whatever fields its rule carries. */
export type DraftStamp = Record<string, unknown> | null

/** The words of one slot, as the section holds them. */
export interface DraftWords {
  readonly text: string
  readonly feelings: ReadonlyArray<string>
}

/** Told, once per write or clear, whether it reached this phone. */
type DraftListener = (wrote: boolean) => void

interface Entry {
  readonly ownerId: string
  readonly dreamId: string
  readonly key: string
  readonly draft: NoteDraft | null
}

const waiting = new Map<string, Entry>()
const listeners: Array<DraftListener> = []
let timer: ReturnType<typeof setTimeout> | undefined
let listening = false

/** Watches draft writes and clears until the returned stop function runs. */
export const onDraftWrite = (listener: DraftListener): (() => void) => {
  listeners.push(listener)
  return () => {
    const at = listeners.indexOf(listener)
    if (at >= 0) listeners.splice(at, 1)
  }
}

/** Sends one write or clear and tells what came of it. The in-memory draft stays either way. */
const write = (entry: Entry): void => {
  const request = entry.draft === null
    ? drafts.clear(entry.ownerId, entry.dreamId, entry.key)
    : drafts.put(entry.ownerId, entry.dreamId, entry.key, entry.draft)
  request.then(
    () => listeners.forEach((listener) => listener(true)),
    () => listeners.forEach((listener) => listener(false)),
  )
}

const flush = (): void => {
  if (timer !== undefined) {
    clearTimeout(timer)
    timer = undefined
  }
  const settled = [...waiting.values()]
  waiting.clear()
  for (const entry of settled) write(entry)
}

const listen = (): void => {
  if (listening) return
  listening = true
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush()
  })
  window.addEventListener("pagehide", flush)
}

/** A waiting slot belongs to one account, one dream and one canonical key. */
const slot = (ownerId: string, dreamId: string, key: string): string => JSON.stringify([ownerId, dreamId, key])

/** Keeps one draft on this phone a moment after it changed. Words and a feeling alone stay. */
export const rememberDraft = (ownerId: string, dreamId: string, key: string, words: DraftWords, base: DraftStamp): void => {
  const feelings = words.feelings.filter((feeling): feeling is WakingFeeling => Schema.is(WakingFeeling)(feeling))
  if (words.text.trim() === "" && feelings.length === 0) {
    forgetDraft(ownerId, dreamId, key)
    return
  }
  waiting.set(slot(ownerId, dreamId, key), { ownerId, dreamId, key, draft: { text: words.text, feelings, base } })
  if (timer === undefined) timer = setTimeout(flush, SETTLE_MS)
  listen()
}

/** Drops one draft at once, together with anything not yet written for its slot. */
export const forgetDraft = (ownerId: string, dreamId: string, key: string): void => {
  waiting.delete(slot(ownerId, dreamId, key))
  write({ ownerId, dreamId, key, draft: null })
  listen()
}

/** Every draft this phone keeps for one dream, under its own slot's key. */
export const readDrafts = async (ownerId: string, dreamId: string): Promise<ReadonlyArray<NoteDraftRow>> => {
  try {
    return await drafts.list(ownerId, dreamId)
  } catch {
    return []
  }
}
