import type { SleepHours } from "../../../../packages/ui/src/index.ts"
import { isAnswer, type Technique, type TrainingItem, type TrainingRecord } from "../../../../packages/domain/src/training.ts"
import type { Dream } from "../domain/Dream.ts"
import { liveItems } from "./Data.ts"
import { sleepGroups, type SleepGroup } from "./Sleep.ts"

type Answer = "yes" | "no" | "skip" | "cleared" | "unanswered"
export type Observation = {
  dream: Dream
  group: SleepGroup
  earlier: TrainingItem[]
  response: Answer
}

// Build the sleep groups before applying tag and date filters. A practice
// earlier in the night still contributes when only a later dream is visible.
export function observePractice(all: readonly Dream[], matching: readonly Dream[], records: readonly TrainingRecord[],
  hours: SleepHours, technique: Technique, measure: "lucid" | "signs" | "tag", tag: string | null) {
  const items = liveItems(records, all)
  const groups = sleepGroups(all, items, hours)
  const groupOf = new Map(groups.flatMap(g => g.dreamIds.map(id => [id, g] as const)))
  const practice = new Map(items.filter(i => i.kind === "practice" && i.technique === technique).map(i => [i.id, i]))
  // Only what a person answered counts. An offer or an invitation is not an answer.
  const answers = new Map(items.filter(i => i.kind === "answer" && i.id.startsWith("answer:" + measure + ":") && isAnswer(i))
    .map(i => [i.dreamId, i.outcome]))
  const observations: Observation[] = []
  for (const dream of matching) {
    const group = groupOf.get(dream.id)
    if (!group) continue
    const earlier = group.practiceIds.flatMap(id => {
      const event = practice.get(id)
      return event && event.at < dream.createdAt ? [event] : []
    })
    const answer = answers.get(dream.id)
    const response: Answer = measure === "tag" ? (tag && dream.tags.includes(tag) ? "yes" : "no") :
      answer === "yes" || answer === "no" || answer === "skip" || answer === "cleared" ? answer : "unanswered"
    observations.push({ dream, group, earlier, response })
  }
  return {
    earlier: observations.filter(row => row.earlier.length > 0),
    other: observations.filter(row => row.earlier.length === 0),
    practiceCount: new Set(observations.flatMap(row => row.earlier.map(p => p.id))).size,
    sessions: new Set(observations.map(row => row.group.id)).size,
    outside: matching.length - observations.length
  }
}
