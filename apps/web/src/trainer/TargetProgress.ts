import type { TrainingItem, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { localInput } from "./Data.ts"

export const results = ["Remembered", "Missed", "Undecided"] as const
export const choices = [...results, "Pending"] as const
type Result = typeof choices[number]
type Mark = { id: string, name: string, result: Result }
export const targetDate = (at: number) => localInput(at).slice(0, 10)
const draftPrefix = "target-mark:"
const eventPrefix = "target-session:"

export const targetSession = (item: TrainingItem) =>
  item.technique === "targets" && item.kind === "practice" && item.id.startsWith(eventPrefix)

// Each encrypted value records a stable assignment and its label at review.
// Names are arbitrary, including punctuation. Only the first two delimiters matter.
export const encodeMark = (mark: Mark) => [mark.id, mark.result, mark.name].join("|")
export const decodeMark = (value: string): Mark => {
  const [id, result, ...name] = value.split("|")
  return { id, name: name.join("|"), result: choices.find(choice => choice === result) ?? "Pending" }
}
export const describeMark = (mark: Mark) => mark.name + " · " + mark.result

export function targetScore(marks: readonly Mark[]) {
  const remembered = marks.filter(m => m.result === "Remembered").length
  const total = remembered + marks.filter(m => m.result === "Missed").length
  return { total, label: total ? remembered + " of " + total + " remembered" : "No scored cues" }
}

export function targetDraft(target: TrainingItem, result: string, now: number): TrainingItem {
  return {
    id: draftPrefix + targetDate(now) + ":" + target.id,
    kind: "step", technique: "targets", at: now, updatedAt: now,
    values: [target.outcome ?? "Target"], outcome: result
  }
}

export const pendingDates = (items: readonly TrainingItem[]) => [...new Set(items
  .filter(i => i.kind === "step" && i.id.startsWith(draftPrefix))
  .map(i => i.id.slice(draftPrefix.length, draftPrefix.length + 10)))].sort().reverse()

/** One confirmation per local target day, even after reopening or retrying.
 * A later correction keeps the event identity and its original practice time. */
export function targetReview(records: readonly TrainingRecord[], date: string, now: number) {
  const id = eventPrefix + date
  const prefix = draftPrefix + date + ":"
  const matches = records.filter(r => r.item.id === id || r.item.id.startsWith(prefix))
  const blocked = matches.some(r => r.conflict)
  const items = matches.filter(r => !r.conflict && !r.item.deleted).map(r => r.item)
  const prior = items.find(i => i.id === id)
  const drafts = items.filter(i => i.id.startsWith(prefix))
  const byTarget = new Map<string, Mark>()
  for (const mark of prior?.values?.map(decodeMark) ?? []) byTarget.set(mark.id, mark)
  for (const { item, conflict } of records) {
    if (item.kind !== "assignment" || item.technique !== "targets" || conflict || item.deleted ||
      targetDate(item.at) > date || byTarget.has(item.id)) continue
    byTarget.set(item.id, { id: item.id, name: item.outcome ?? "Target", result: "Pending" })
  }
  for (const draft of drafts) {
    const target = draft.id.slice(prefix.length)
    const result = choices.find(r => r === draft.outcome) ?? "Pending"
    byTarget.set(target, { id: target, name: draft.values?.[0] ?? "Target", result })
  }
  const marks = [...byTarget.values()]
  const score = targetScore(marks)
  const at = prior?.at ?? now
  const snapshot = JSON.stringify([prior?.updatedAt, marks])
  const item: TrainingItem = {
    ...prior, id, kind: "practice", technique: "targets", at, updatedAt: now,
    values: marks.map(encodeMark), outcome: score.label
  }
  return { item, marks, score, drafts, prior, blocked, snapshot }
}

// Keep pre-session history readable. An old individual attempt never
// enters the score for a newer confirmed session.
export function targetTallies(items: readonly TrainingItem[]) {
  const counts = new Map<string, Map<string, number>>()
  const add = (id: string, result: string) => {
    const row = counts.get(id) ?? new Map<string, number>()
    row.set(result, (row.get(result) ?? 0) + 1)
    counts.set(id, row)
  }
  for (const item of items) {
    if (item.kind !== "practice" || item.technique !== "targets") continue
    if (item.id.startsWith("target:")) add(item.id.split(":")[1], item.outcome ?? "")
    if (targetSession(item)) for (const mark of item.values?.map(decodeMark) ?? []) add(mark.id, mark.result)
  }
  return (id: string) => results.map(r => r + " " + (counts.get(id)?.get(r) ?? 0)).join(" · ")
}
