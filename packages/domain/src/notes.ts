import { Schema } from "effect"

/** Upper bounds for one dream-linked note. Times are epoch milliseconds. */
export const NOTE_LIMITS = {
  idMaxLength: 64,
  textMaxLength: 4000,
} as const

/** Stable identifiers for curated stories. They come from the library and never from a title. */
export const StoryId = Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/))
export type StoryId = typeof StoryId.Type

export const WakingFeeling = Schema.Literals(["Calm", "Uneasy", "Curious", "Awe"])
export type WakingFeeling = typeof WakingFeeling.Type

/** The order feelings are always kept in, whatever order they were chosen in. */
export const WAKING_FEELINGS: readonly WakingFeeling[] = ["Calm", "Uneasy", "Curious", "Awe"]

export const ReflectionTopic = Schema.Literals(["waking", "residue", "associations", "shadow", "archetypes", "ancestry"])
export type ReflectionTopic = typeof ReflectionTopic.Type

/** What a note is about: one reflection topic, one story, or two different stories. */
export const NoteTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("topic"), topic: ReflectionTopic }),
  Schema.Struct({ kind: Schema.Literal("story"), story: StoryId }),
  Schema.Struct({ kind: Schema.Literal("pair"), story: StoryId, other: StoryId }),
]).check(Schema.makeFilter((target) => target.kind !== "pair" || target.story !== target.other))
export type NoteTarget = typeof NoteTarget.Type

/**
 * One note per key per dream. The kind prefix keeps a topic, a story and a
 * pair apart, and ":" cannot occur inside a story ID. A stored pair key is in
 * sorted order, so both orders of a choice are one key.
 */
export const NoteKey = Schema.String.check(
  Schema.isPattern(/^(topic:[a-z]+|story:[\w-]+|pair:[\w-]+:[\w-]+)$/),
  Schema.makeFilter((key: string) => {
    const [kind, first, second] = key.split(":")
    const ids = /^[\w-]{1,64}$/
    if (kind === "topic") return Boolean(Schema.is(ReflectionTopic)(first))
    if (kind === "story") return ids.test(first)
    return ids.test(first) && ids.test(second) && first < second
  })
)
export type NoteKey = typeof NoteKey.Type

/** Feelings belong to waking alone; every other topic is answered in words. */
export const NoteInput = Schema.Struct({
  target: NoteTarget,
  text: Schema.String,
  feelings: Schema.Array(WakingFeeling),
})
export type NoteInput = typeof NoteInput.Type

const NoteContentFilter = Schema.makeFilter((content: NoteContent) => {
  const waking = content.key === "topic:waking"
  const sorted = WAKING_FEELINGS.filter((feeling) => content.feelings.includes(feeling))
  return content.text === content.text.trim() && (content.text !== "" || content.feelings.length > 0) &&
    (waking || content.feelings.length === 0) && content.feelings.join() === sorted.join()
})

/** A note as kept: trimmed, never empty, feelings in canonical order on waking alone. */
export const NoteContent = Schema.Struct({
  key: NoteKey,
  text: Schema.String.check(Schema.isMaxLength(NOTE_LIMITS.textMaxLength)),
  feelings: Schema.Array(WakingFeeling).check(Schema.isMaxLength(WAKING_FEELINGS.length)),
}).check(NoteContentFilter)
export type NoteContent = typeof NoteContent.Type

/** An ID as kept: trimmed, with at least one character. */
const NoteId = Schema.String.check(
  Schema.isBetweenLength(1, NOTE_LIMITS.idMaxLength),
  Schema.makeFilter((id: string) => id === id.trim() && /\S/.test(id))
)

/** One note on one dream. The content rule is the same as for a note on its own. */
export const DreamNote = Schema.Struct({
  ...NoteContent.fields,
  id: NoteId,
  dreamId: NoteId,
  createdAt: Schema.Natural,
  updatedAt: Schema.Natural,
}).check(NoteContentFilter)
export type DreamNote = typeof DreamNote.Type

/** The same key for a pair whichever story was chosen first. */
export const noteKey = (target: NoteTarget): NoteKey => {
  switch (target.kind) {
    case "topic": return `topic:${target.topic}`
    case "story": return `story:${target.story}`
    case "pair": return `pair:${[target.story, target.other].sort().join(":")}`
  }
}

/**
 * The rule for what may be kept. Waking may be feelings, words, or both; any
 * other topic needs words and no feelings. Unknown topics, feelings or story
 * IDs, a story compared with itself, text over the limit and nothing to save
 * are all rejected. Text is trimmed and feelings keep their canonical order.
 */
export const prepareNote = (input: unknown): NoteContent | null => {
  if (!Schema.is(NoteInput)(input)) return null
  const text = input.text.trim()
  if (text.length > NOTE_LIMITS.textMaxLength) return null
  const content = {
    key: noteKey(input.target),
    text,
    feelings: WAKING_FEELINGS.filter((feeling) => input.feelings.includes(feeling)),
  }
  return Schema.is(NoteContent)(content) ? content : null
}

/** A new note. The caller supplies the ID and the clock, so the same input gives the same record. */
export const createDreamNote = (
  note: { id: unknown; dreamId: unknown; input: unknown; now: unknown }
): DreamNote | null => {
  const content = prepareNote(note.input)
  const id = typeof note.id === "string" ? note.id.trim() : note.id
  const dreamId = typeof note.dreamId === "string" ? note.dreamId.trim() : note.dreamId
  if (content === null || !Schema.is(NoteId)(id) || !Schema.is(NoteId)(dreamId) || !Schema.is(Schema.Natural)(note.now)) return null
  const record = { id, dreamId, createdAt: note.now, updatedAt: note.now, ...content }
  return Schema.is(DreamNote)(record) ? record : null
}
