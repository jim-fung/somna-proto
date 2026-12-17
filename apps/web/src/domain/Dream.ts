import { Query } from "effect/ui"
import { DREAM_LIMITS, DreamSchema, normalizeTags, prepareEntry, SaveInputSchema } from "../../../../packages/domain/src/dream.ts"

// The storage contract's schema, limits and tag rule, reused as they are so the UI can't drift.
export { DREAM_LIMITS, DreamSchema, SaveInputSchema, normalizeTags }
export const SaveInput = SaveInputSchema
export type SaveInput = typeof SaveInput.Type

/** One entry as the UI reads it: the shared storage schema. */
export const Dream = DreamSchema
export type Dream = typeof Dream.Type

/** How many tags stay one tap away at night. */
export const MAX_PINS = 4
export const MAX_TITLE = 120

type Words = Pick<Dream, "text" | "tags" | "voice">

/**
 * How an entry's words are kept: an optional title, a blank line, then the
 * dream. A single line is a title on its own.
 */
export const composeDream = (title: string, body: string): string => {
  const head = title.trim()
  const rest = body.trim()
  if (head === "") return rest
  if (rest === "") return head
  return `${head}\n\n${rest}`
}

export const parseDream = (text: string): { readonly title: string; readonly body: string } => {
  const cut = text.indexOf("\n\n")
  const shortLine = !text.includes("\n") && text.trim().length <= MAX_TITLE
  if (cut < 0) return { title: shortLine ? text.trim() : "", body: shortLine ? "" : text.trim() }
  const title = text.slice(0, cut).trim()
  if (title === "" || title.includes("\n") || title.length > MAX_TITLE) return { title: "", body: text.trim() }
  return { title, body: text.slice(cut + 2).trim() }
}

/** The first line of a dream, shortened for a list row. */
export const firstLine = (text: string, max = 72): string => {
  const line = text.split("\n").find((part) => part.trim() !== "")?.trim() ?? ""
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** What a list row calls the entry: its title, else its first line, else its tags. */
export const headingOf = (dream: Words): string => {
  const { title, body } = parseDream(dream.text)
  if (title !== "") return title
  if (body !== "") return firstLine(body)
  if (dream.voice?.transcript) return firstLine(dream.voice.transcript)
  if (dream.voice?.tone) return "Voice reflection"
  return dream.tags.join(" · ") || "Suggestions expired"
}

/** Only the display heading falls back to tags. The user's words stay independent. */
export const textOfKeep = (text: string, tags: ReadonlyArray<string>): string =>
  prepareEntry({ text, tags })?.text ?? ""

/** Paragraphs of a dream's body, split on blank lines. */
export const paragraphs = (body: string): ReadonlyArray<string> =>
  body.split(/\n\s*\n/).map((part) => part.trim()).filter((part) => part !== "")

const timeFormat = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })
const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" })
const olderDayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" })
const weekdayFormat = new Intl.DateTimeFormat("en-GB", { weekday: "long" })

/** Local wall-clock `HH:MM`. */
export const formatTime = (epochMillis: number): string => timeFormat.format(new Date(epochMillis))

/** `17 December` in the device's time zone. */
export const formatDay = (epochMillis: number): string =>
  (new Date(epochMillis).getFullYear() === new Date().getFullYear() ? dayFormat : olderDayFormat).format(epochMillis)

export const formatWeekday = (epochMillis: number): string => weekdayFormat.format(new Date(epochMillis))

/** `17 December · 05:12`. */
export const formatStamp = (epochMillis: number): string =>
  `${formatDay(epochMillis)} · ${formatTime(epochMillis)}`

/** Groups entries by local day, keeping the order they arrive in. */
export const groupByDay = (dreams: ReadonlyArray<Dream>): ReadonlyArray<{
  readonly key: string
  readonly day: string
  readonly weekday: string
  readonly dreams: ReadonlyArray<Dream>
}> => {
  const groups: Array<{ key: string; day: string; weekday: string; dreams: Array<Dream> }> = []
  for (const dream of dreams) {
    const date = new Date(dream.createdAt)
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
    const last = groups[groups.length - 1]
    if (last !== undefined && last.key === key) last.dreams.push(dream)
    else groups.push({ key, day: formatDay(dream.createdAt), weekday: formatWeekday(dream.createdAt), dreams: [dream] })
  }
  return groups
}

/** Every invalidation tag of the journal. A committed save refetches every query carrying it. */
export const JournalTag = Query.Tag("somna/journal")

const monthFormat = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" })
export const formatMonth = (epochMillis: number): string => monthFormat.format(epochMillis)
