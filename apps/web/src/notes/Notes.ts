/**
 * Dream-linked notes on this phone, kept in the trainer collection of the
 * journal database. Like the tag catalogue, a note is one item of kind `tags`
 * with a reserved id, so the trainer, its analytics and the tag catalogue
 * pass over it, while the same outbox, encryption, conflict rule and dream
 * purge carry it between devices.
 *
 * What a stored item holds:
 * - `id`: `note:` and a hash of the dream id and the note key. Nothing about
 *   the topic, story, feelings or wording can be read from it.
 * - `dreamId`: the dream it belongs to. Purging that dream tombstones the item.
 * - `values`: encrypted. One header (key, feelings, creation time), then the
 *   text in pieces short enough for the envelope.
 */
import { Schema } from "effect"
import { DreamNote, NOTE_LIMITS, prepareNote, type NoteContent, type NoteKey } from "../../../../packages/domain/src/notes.ts"
import { removedItem, type TrainingItem, type TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { JournalTag } from "../domain/Dream.ts"
import { changedLocally } from "../sync/Runtime.ts"
import { checkBinding } from "../sync/Transport.ts"
import { trainingState, writeTraining } from "../trainer/Storage.ts"

export const NOTE_ID_PREFIX = "note:"
/** The widest piece of text the envelope carries, as code units. */
const PIECE = 240
/** Ids are `note:` and forty hex characters, inside the note id limit of 64. */
const HASH_LENGTH = 20

/** The same id on every device for one dream and one canonical key: 46 characters. */
export const noteId = async (dreamId: string, key: NoteKey): Promise<string> => {
  const data = new TextEncoder().encode(JSON.stringify(["somna/note/1", dreamId, key]))
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data))
  return NOTE_ID_PREFIX + [...hash.slice(0, HASH_LENGTH)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Whether an item is a note. Notes share the catalogue's kind, so no wire format changes. */
export const isNoteItem = (item: TrainingItem): boolean => item.kind === "tags" && item.id.startsWith(NOTE_ID_PREFIX)

/** The header, as kept in the first value. */
interface Header { readonly v: number; readonly k: string; readonly f: ReadonlyArray<string>; readonly c: number }

/** Cuts text into pieces of at most `PIECE` code units without splitting a character. */
const pieces = (text: string): string[] => {
  const out: string[] = []
  let piece = ""
  for (const character of text) {
    if (piece.length + character.length > PIECE) {
      out.push(piece)
      piece = ""
    }
    piece += character
  }
  if (piece !== "") out.push(piece)
  return out
}

/** The item that stores a note. `at` is when the note was first written; it never moves after that. */
export const noteItem = (note: DreamNote): TrainingItem => ({
  id: note.id,
  kind: "tags",
  at: note.createdAt,
  updatedAt: note.updatedAt,
  dreamId: note.dreamId,
  values: [JSON.stringify({ v: 1, k: note.key, f: note.feelings, c: note.createdAt }), ...pieces(note.text)],
})

/** A tombstone: the same id, kind, dream and times, and nothing else. */
const tombstone = (item: TrainingItem, now: number): TrainingItem => ({
  ...removedItem(item),
  ...(item.dreamId === undefined ? {} : { dreamId: item.dreamId }),
  updatedAt: now,
})

/**
 * The note an item holds, or null when it is cleared. "unreadable" is the
 * answer when anything is off: an id that is not the hash of this dream and
 * key (so a note can never be moved to another dream), a header or content
 * the note rule refuses, or a creation time that disagrees with the item.
 * Such an item is never shown.
 */
export const decodeNote = async (item: TrainingItem): Promise<DreamNote | null | "unreadable"> => {
  if (!isNoteItem(item)) return "unreadable"
  if (item.deleted === true) return null
  const values = item.values ?? []
  let header: unknown
  try {
    header = JSON.parse(values[0] ?? "")
  } catch {
    return "unreadable"
  }
  if (typeof header !== "object" || header === null || item.dreamId === undefined) return "unreadable"
  const { v, k, f, c } = header as Header
  const note = { id: item.id, dreamId: item.dreamId, createdAt: c, updatedAt: item.updatedAt, key: k, text: values.slice(1).join(""), feelings: f }
  if (v !== 1 || !Schema.is(DreamNote)(note) || note.createdAt !== item.at || note.id !== await noteId(note.dreamId, note.key)) {
    return "unreadable"
  }
  return note
}

// ---- Reading ----------------------------------------------------------------------------------

/** A note as this phone holds it. `version` is the revision it rests on; `pending` means an edit is still to be sent. */
export const SavedNote = Schema.Struct({ ...DreamNote.fields, version: Schema.Natural, pending: Schema.Boolean })
export type SavedNote = typeof SavedNote.Type

/**
 * Two answers to one note, as the server holds them: what it currently keeps
 * and what it kept aside. Either may be this phone's own write. A side is
 * null when it was cleared, or when it cannot be read (`unreadable`).
 */
export const NoteConflict = Schema.Struct({
  id: Schema.String,
  dreamId: Schema.String,
  /** The key when either side could be read. */
  key: Schema.String,
  /** The revision the two sides are attached to. */
  version: Schema.Natural,
  current: Schema.NullOr(DreamNote),
  proposed: Schema.NullOr(DreamNote),
  /** Such a conflict is reported, but its sides cannot be chosen for the person. */
  unreadable: Schema.Boolean,
})
export type NoteConflict = typeof NoteConflict.Type

export interface DreamNotes {
  /** Live notes in key order, at most one per key. */
  readonly notes: ReadonlyArray<SavedNote>
  /** Notes with two answers, waiting for the person's choice. */
  readonly conflicts: ReadonlyArray<NoteConflict>
}

const byKey = (a: { readonly key: string }, b: { readonly key: string }) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0

/**
 * One side of a conflict, for the dream it is read for. Unreadable when it
 * is another item's, when a live side belongs to another dream, or when a
 * cleared side still names another dream. The server strips the dream from a
 * cleared side, so a cleared side without one belongs here.
 */
const sideOf = async (item: TrainingItem, record: TrainingRecord, dreamId: string): Promise<DreamNote | null | "unreadable"> => {
  if (item.id !== record.item.id) return "unreadable"
  if (item.deleted === true) return item.dreamId === undefined || item.dreamId === dreamId ? null : "unreadable"
  const live = await decodeNote(item)
  return live !== null && live !== "unreadable" && live.dreamId !== dreamId ? "unreadable" : live
}

/** The conflict a record holds, in the form the editor reads. Either side may be the cleared one. */
const conflictOf = async (record: TrainingRecord, dreamId: string): Promise<NoteConflict> => {
  const current = await sideOf(record.item, record, dreamId)
  const proposed = record.conflict === undefined ? "unreadable" : await sideOf(record.conflict, record, dreamId)
  const key = (side: DreamNote | null | "unreadable") => side !== null && side !== "unreadable" ? side.key : ""
  return {
    id: record.item.id,
    dreamId,
    key: key(current) !== "" ? key(current) : key(proposed),
    version: record.version,
    current: current === "unreadable" ? null : current,
    proposed: proposed === "unreadable" ? null : proposed,
    unreadable: current === "unreadable" || proposed === "unreadable",
  }
}

/**
 * The notes of one dream from the collection. A record belongs to the dream
 * when either side of it names the dream, so a conflict whose own side was
 * cleared is still found through the side kept aside. Cleared and unreadable
 * notes are left out, and nothing of another dream is read.
 */
export const dreamNotes = async (
  records: ReadonlyArray<TrainingRecord>,
  dreamId: string,
  pending: ReadonlyArray<{ readonly item: TrainingItem }> = [],
): Promise<DreamNotes> => {
  const waiting = new Set(pending.map((edit) => edit.item.id))
  const notes = new Map<string, SavedNote>()
  const conflicts: Array<NoteConflict> = []
  for (const record of records) {
    if (!isNoteItem(record.item)) continue
    if (record.conflict !== undefined) {
      if ([record.item, record.conflict].some((side) => side.dreamId === dreamId)) conflicts.push(await conflictOf(record, dreamId))
      continue
    }
    if (record.item.dreamId !== dreamId) continue
    const live = await decodeNote(record.item)
    if (live === null || live === "unreadable") continue
    const known = notes.get(live.key)
    // Should two items claim one key, the later write is the one shown.
    if (known === undefined || known.updatedAt <= live.updatedAt) {
      notes.set(live.key, { ...live, version: record.version, pending: waiting.has(live.id) })
    }
  }
  return { notes: [...notes.values()].sort(byKey), conflicts: conflicts.sort(byKey) }
}

/** The notes of one dream as this phone holds them now. */
export const loadDreamNotes = async (ownerId: string, dreamId: string): Promise<DreamNotes> => {
  const state = await trainingState(ownerId)
  return dreamNotes(state.records, dreamId, state.pending)
}

/** A dream with a note that has two answers, and the section where the choice is made. */
export const NoteReview = Schema.Struct({ dreamId: Schema.String, section: Schema.Literals(["reflection", "mythology"]) })
export type NoteReview = typeof NoteReview.Type

/** The key, as the header in the first value of a side names it. */
const KeyHeader = Schema.Struct({ k: Schema.String })

/** The key a side's header carries, or undefined when it has none to read. */
const headerKey = (item: TrainingItem): string | undefined => {
  let header: unknown
  try {
    header = JSON.parse((item.values ?? [])[0] ?? "")
  } catch {
    return undefined
  }
  return Schema.is(KeyHeader)(header) ? header.k : undefined
}

/**
 * Dreams with a note waiting for a choice, and where it is settled:
 * Self-reflection for a topic, World Mythologies for a story or a pair.
 * The dream is whichever side names it (a cleared side carries none). Only
 * which dream and what kind of note is read here; nothing is decoded. A
 * record with no dream or no readable key on either side is left out: no
 * entry can settle it. A key whose story is no longer in the catalogue still
 * points to World Mythologies, because story ids are only ever added, never
 * removed.
 */
export const noteReviews = (records: ReadonlyArray<TrainingRecord>): ReadonlyArray<NoteReview> => {
  const reviews: Array<NoteReview> = []
  for (const record of records) {
    if (record.conflict === undefined || !(isNoteItem(record.item) || isNoteItem(record.conflict))) continue
    const dreamId = record.item.dreamId ?? record.conflict.dreamId
    const key = headerKey(record.item) ?? headerKey(record.conflict)
    if (dreamId === undefined || key === undefined) continue
    reviews.push({ dreamId, section: key.startsWith("topic:") ? "reflection" : "mythology" })
  }
  return reviews
}

// ---- Writing ----------------------------------------------------------------------------------

/**
 * What the editor last saw of a note. A save built on anything else is stale.
 * `undefined` means no note existed. `chosen` names the side the person picked
 * in a conflict, and is set only when a draft was re-based on that choice: its
 * save may follow the choice's acknowledgement, one revision, while this phone
 * still holds exactly those words.
 */
export type NoteStamp = {
  readonly version: number
  readonly updatedAt: number
  readonly chosen?: DreamNote
} | undefined

export const NoteWriteResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("saved"), note: SavedNote }),
  Schema.Struct({ status: Schema.Literal("cleared") }),
  /** `conflict` is the choice now waiting, when the stale save met one. */
  Schema.Struct({ status: Schema.Literal("stale"), conflict: Schema.NullOr(NoteConflict) }),
  Schema.Struct({ status: Schema.Literal("invalid") }),
])
export type NoteWriteResult = typeof NoteWriteResult.Type

const saved = (note: DreamNote, version: number): NoteWriteResult => ({ status: "saved", note: { ...note, version, pending: true } })
const invalid: NoteWriteResult = { status: "invalid" }

/** Stores one item and queues it. `resolve` marks it as the person's own choice in a conflict. */
const commit = async (ownerId: string, item: TrainingItem, resolve = false): Promise<void> => {
  checkBinding(ownerId, new AbortController().signal)
  await writeTraining(ownerId, [item], resolve)
  changedLocally(ownerId, "training")
}

/** The note's item as this phone holds it, and whether a choice made here is still waiting to be sent. */
const held = async (ownerId: string, id: string): Promise<{ record: TrainingRecord | undefined; resolving: boolean }> => {
  const state = await trainingState(ownerId)
  return {
    record: state.records.find((entry) => entry.item.id === id),
    resolving: state.pending.some((edit) => edit.item.id === id && edit.resolve)
  }
}

/** Whether the stored item is still, word for word, the note the person chose. */
const holdsChosen = async (record: TrainingRecord, chosen: DreamNote): Promise<boolean> => {
  const note = await decodeNote(record.item)
  return note !== null && note !== "unreadable" && note.id === chosen.id && note.key === chosen.key &&
    note.dreamId === chosen.dreamId && note.createdAt === chosen.createdAt && note.updatedAt === chosen.updatedAt &&
    note.text === chosen.text && note.feelings.join() === chosen.feelings.join()
}

/**
 * Whether the note moved on since `base` was read, or is waiting for a choice.
 * An ordinary save rests on the exact revision and time it was read at. A save
 * on the note a person chose in a conflict may follow that choice's
 * acknowledgement — one revision at most, and only while this phone still
 * holds the chosen words. Any other revision, any other write, is stale.
 */
const isStale = async (record: TrainingRecord | undefined, base: NoteStamp): Promise<boolean> => {
  if (record?.conflict !== undefined) return true
  if (base === undefined) return record !== undefined
  if (record === undefined) return true
  const chosen = base.chosen
  if (chosen === undefined) return base.version !== record.version || base.updatedAt !== record.item.updatedAt
  return (record.version !== base.version && record.version !== base.version + 1) || !(await holdsChosen(record, chosen))
}

/** Whether both answers the server holds are clears: nothing of this note is left to keep. */
const bothCleared = (record: TrainingRecord): boolean =>
  record.conflict !== undefined && record.item.deleted === true && record.conflict.deleted === true

/** `stale`, with the conflict the note now waits on when it waits on one. */
const stale = async (record: TrainingRecord | undefined, dreamId: string): Promise<NoteWriteResult> =>
  ({ status: "stale", conflict: record?.conflict === undefined ? null : await conflictOf(record, dreamId) })

/**
 * Creates or updates one note. `base` is the stamp of the note as read, or
 * undefined for a new note. Nothing is stored for an invalid note, for a save
 * built on a note that has since moved on or waits on a conflict, or over
 * one this adapter cannot read. A conflict is settled by `resolveNote` alone,
 * but one kind needs no choice: when two devices cleared the same note
 * offline, the server keeps both clears beside each other, and neither side
 * names a dream or holds words, so no section can show it and no side can be
 * chosen. Such a record has nothing left to lose, so a save over it is the
 * person's own choice: it is queued with `resolve`, and the server drops the
 * two clears and keeps the new words.
 */
export const writeNote = async (
  ownerId: string,
  dreamId: string,
  input: unknown,
  base: NoteStamp,
  now: number,
): Promise<NoteWriteResult> => {
  const content = prepareNote(input)
  if (content === null) return invalid
  const id = await noteId(dreamId, content.key)
  const { record, resolving } = await held(ownerId, id)
  const settled = record !== undefined && bothCleared(record)
  if (!settled && await isStale(record, base)) return stale(record, dreamId)
  const before = record === undefined ? undefined : await decodeNote(record.item)
  if (before === "unreadable") return invalid
  // A note keeps the time it was first written, whatever is changed later.
  const createdAt = before == null ? record?.item.at ?? now : before.createdAt
  const note: DreamNote = { id, dreamId, createdAt, updatedAt: now, ...content }
  if (!Schema.is(DreamNote)(note)) return invalid
  // A save while the person's own choice is still queued stands in for it: the
  // words are written on the side they kept, so the server takes this as the
  // choice instead of an edit that a waiting conflict would refuse.
  await commit(ownerId, noteItem(note), settled || resolving)
  return saved(note, record?.version ?? 0)
}

/**
 * Clears one note. Only a tombstone is stored and queued; it carries no
 * content. A note in conflict is not cleared here: it waits for a choice,
 * unless both of the server's sides are already clears, in which case there
 * is nothing left to clear and the note answers cleared.
 */
export const removeNote = async (
  ownerId: string,
  dreamId: string,
  key: NoteKey,
  base: NoteStamp,
  now: number,
): Promise<NoteWriteResult> => {
  const id = await noteId(dreamId, key)
  const { record, resolving } = await held(ownerId, id)
  if (record === undefined || (record.item.deleted === true && record.conflict === undefined)) return invalid
  if (bothCleared(record)) return { status: "cleared" }
  if (await isStale(record, base)) return stale(record, dreamId)
  await commit(ownerId, tombstone(record.item, now), resolving)
  return { status: "cleared" }
}

/** The same two sides, as the editor was shown them. */
const sameSides = (shown: NoteConflict, now: NoteConflict): boolean =>
  shown.version === now.version && JSON.stringify(shown.current) === JSON.stringify(now.current) &&
  JSON.stringify(shown.proposed) === JSON.stringify(now.proposed)

/**
 * Settles the conflict exactly as the editor displayed it: `"current"` is
 * what the server keeps, `"proposed"` what it kept aside. A side that was
 * cleared wins as a tombstone. Refused when either side cannot be read or
 * has changed since it was displayed.
 */
export const resolveNote = async (ownerId: string, conflict: NoteConflict, side: "current" | "proposed"): Promise<boolean> => {
  if (conflict.unreadable) return false
  const { record } = await held(ownerId, conflict.id)
  if (record?.conflict === undefined || !sameSides(conflict, await conflictOf(record, conflict.dreamId))) return false
  const chosen = side === "current" ? record.item : record.conflict
  await commit(ownerId, chosen.deleted === true ? tombstone(chosen, chosen.updatedAt) : chosen, true)
  return true
}

/** Queries on the journal re-run when a note is saved, as they do for the trainer. */
export const NotesTag = JournalTag
