import { Schema } from "effect"

export const TagKind = Schema.Literals(["feeling", "person", "place", "symbol"])
export type TagKind = typeof TagKind.Type

export const TagDefinition = Schema.Struct({
  name: Schema.String,
  kind: TagKind
})
export type TagDefinition = typeof TagDefinition.Type

/**
 * The tag catalogue: the four pinned feelings and the people, places and
 * symbols a dream commonly carries. Any other tag is kept as typed.
 */
export const catalogue: ReadonlyArray<TagDefinition> = [
  { name: "Awe", kind: "feeling" },
  { name: "Dread", kind: "feeling" },
  { name: "Nostalgia", kind: "feeling" },
  { name: "Confusion", kind: "feeling" },
  { name: "Calm", kind: "feeling" },
  { name: "Joy", kind: "feeling" },
  { name: "Fear", kind: "feeling" },
  { name: "Sadness", kind: "feeling" },
  { name: "Wonder", kind: "feeling" },
  { name: "Anger", kind: "feeling" },
  { name: "Peace", kind: "feeling" },
  { name: "Anxiety", kind: "feeling" },
  { name: "Hope", kind: "feeling" },
  { name: "Grief", kind: "feeling" },
  { name: "Love", kind: "feeling" },
  { name: "Amusement", kind: "feeling" },
  { name: "My sister", kind: "person" },
  { name: "My brother", kind: "person" },
  { name: "My mother", kind: "person" },
  { name: "My father", kind: "person" },
  { name: "A friend", kind: "person" },
  { name: "A stranger", kind: "person" },
  { name: "My partner", kind: "person" },
  { name: "Ocean", kind: "place" },
  { name: "Boat", kind: "place" },
  { name: "Childhood home", kind: "place" },
  { name: "School", kind: "place" },
  { name: "Forest", kind: "place" },
  { name: "City", kind: "place" },
  { name: "River", kind: "place" },
  { name: "Mountain", kind: "place" },
  { name: "Train", kind: "place" },
  { name: "Garden", kind: "place" },
  { name: "Flying", kind: "symbol" },
  { name: "Falling", kind: "symbol" },
  { name: "Water", kind: "symbol" },
  { name: "Fire", kind: "symbol" },
  { name: "Teeth", kind: "symbol" },
  { name: "Door", kind: "symbol" },
  { name: "Mirror", kind: "symbol" },
  { name: "Stairs", kind: "symbol" },
  { name: "Snake", kind: "symbol" },
  { name: "Bird", kind: "symbol" },
  { name: "Cat", kind: "symbol" },
  { name: "Storm", kind: "symbol" },
  { name: "Light", kind: "symbol" },
  { name: "Late", kind: "symbol" }
]

export const defaultPins: ReadonlyArray<string> = ["Awe", "Dread", "Nostalgia", "Confusion"]

export const feelings: ReadonlyArray<string> = catalogue
  .filter((tag) => tag.kind === "feeling")
  .map((tag) => tag.name)

export const kindLabel = (kind: TagKind): string =>
  kind === "feeling" ? "Feelings" : kind === "person" ? "People" : kind === "place" ? "Places" : "Symbols"

/** The catalogue entries of one kind that match `search`, or all of them when it is blank. */
export const searchCatalogue = (kind: TagKind, search: string): ReadonlyArray<TagDefinition> => {
  const needle = search.trim().toLowerCase()
  return catalogue.filter((tag) => tag.kind === kind && (needle === "" || tag.name.toLowerCase().includes(needle)))
}
