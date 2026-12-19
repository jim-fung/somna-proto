import type { Dream } from "../domain/Dream.ts"

/**
 * The 25 fictional dreams of the Patterns study. They belong to nobody and
 * never mix with the personal journal; they exist so the views can be shown
 * and checked with known answers.
 *
 * The study divides them by the Ocean tag. Ten carry it: Awe 6/10, Calm 4/10.
 * Fifteen do not: Awe 3/15, Calm 6/15. Sample 05 carries both feelings.
 * Samples 07, 15, 16, 19, 22, 23 and 24 count in their group without either.
 */
const SAMPLE_OCEAN = "Ocean"

const rows: ReadonlyArray<readonly [title: string, body: string, tags: string]> = [
  ["The blue boat", "The little blue boat hovered a metre above the ocean.", "Ocean Awe Boat"],
  ["A wing of glass", "A bird unfolded a wing of coloured glass.", "Bird Awe"],
  ["The white gull", "I followed a giant white gull across the ocean.", "Ocean Awe Bird"],
  ["Library steps", "I sat reading in the afternoon sun.", "Calm Library"],
  ["The quiet harbour", "We tied our boat to the jetty and watched the ocean.", "Ocean Calm Boat"],
  ["The silver tide", "Elke golf gaf licht. The whole ocean shone silver.", "Ocean Awe Calm"],
  ["A canal in winter", "My paper boat floated down a quiet canal.", "Boat Calm"],
  ["Feathers", "A blackbird stole my breakfast.", "Bird"],
  ["The glass city", "The whole city was built inside a crystal.", "Awe City"],
  ["Under the waves", "Below the ocean was a second sky.", "Ocean Awe"],
  ["Sunday morning", "I curled up next to the window.", "Calm Home"],
  ["Low tide", "I put my feet into the still ocean.", "Ocean Calm"],
  ["The garden", "A tiny bird rested on my hand.", "Bird Calm"],
  ["A sail of stars", "Our sail caught the stars above the ocean.", "Ocean Awe Boat"],
  ["The old orchard", "It smelled of pears and summer rain.", "Calm"],
  ["The missed train", "The station had no platform four.", "Station"],
  ["The red kite", "A red kite circled over a restless ocean.", "Ocean Bird"],
  ["Floating mountains", "The mountains drifted past my window.", "Awe Mountains"],
  ["A second moon", "Another moon rose out of the ocean.", "Ocean Awe"],
  ["A familiar face", "A friend waved from the tram.", "Friend"],
  ["Warm rain", "I could hear rain on the kitchen roof.", "Calm Home"],
  ["Sand in my shoes", "I slept on a blanket by the ocean.", "Ocean Calm"],
  ["The window", "A sparrow knocked on the glass.", "Bird"],
  ["Lost keys", "I searched for a key at the edge of the forest.", "Forest Key"],
  ["Platform nine", "I ran all the way to the station.", "Station"]
]

const YEAR = 2026

/** Sample 00 is 18 December; the last seven are 30 to 24 November. */
const sampleTime = (id: number): number => {
  const [month, date] = id < 18 ? [11, 18 - id] : [10, 48 - id]
  return new Date(YEAR, month, date, 12, 0, 0).getTime()
}

export const sampleDreams: ReadonlyArray<Dream> = rows.map(([title, body, tags], id) => {
  const createdAt = sampleTime(id)
  return {
    id: `sample-${String(id).padStart(2, "0")}`,
    text: `${title}\n\n${body}`,
    tags: tags.split(" "),
    createdAt,
    updatedAt: createdAt,
    revision: 1
  }
})

export const SAMPLE_SPLIT = SAMPLE_OCEAN

/** How a sample is named on screen and in source lists. */
export const sampleLabel = (dream: Dream): string => `Sample ${dream.id.slice(-2)}`
