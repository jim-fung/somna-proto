/**
 * The World Mythologies catalogue: three curated examples, kept on this
 * phone so browsing and reading work offline. Each entry is an original
 * retelling of one passage, with its citation and a link to the passage
 * online. Nothing here says what a story means: it stays in its own context
 * and its relevance is left to the reader.
 */
import { Schema } from "effect"
import { noteKey, type NoteKey } from "../../../../packages/domain/src/notes.ts"

/** The images the stories are browsed by. */
export const MOTIFS = [
  { id: "boat", label: "Boat" },
  { id: "shore", label: "Shore" },
  { id: "birds", label: "Birds" }
] as const
export const Motif = Schema.Literals(["boat", "shore", "birds"])
export type Motif = typeof Motif.Type

/** Ids never change, whatever a title or wording does later. */
export const StoryId = Schema.Literals(["shipwrecked-sailor", "odyssey", "gilgamesh"])
export type StoryId = typeof StoryId.Type

export const Story = Schema.Struct({
  id: StoryId,
  title: Schema.String,
  place: Schema.String,
  /** One line under the title. */
  sub: Schema.String,
  motifs: Schema.Array(Motif),
  /** The retelling, in this app's own words. Shown when the story is read on its own. */
  copy: Schema.String,
  /** The same passage in two lines, for reading beside another story. */
  short: Schema.String,
  /**
   * What the story asks about the reader's own dream. It never assumes the
   * dream has the story's image in it, and nothing answers it but the reader.
   */
  prompt: Schema.String,
  /** The citation, as shown under Source & context. */
  ref: Schema.String,
  /** The passage online. Opens only when the reader asks for it. */
  url: Schema.String.check(Schema.isPattern(/^https:\/\//))
})
export type Story = typeof Story.Type

export const STORIES: ReadonlyArray<Story> = [
  {
    id: "shipwrecked-sailor",
    title: "The Shipwrecked Sailor",
    place: "Ancient Egypt",
    sub: "A stranger on an island",
    motifs: ["boat", "shore"],
    copy: "A sailor survives a wreck when a wave carries him to an island. Alone at first, he later meets an enormous serpent who welcomes him as a guest.",
    prompt: "What sort of welcome, if any, does your dream bring to mind?",
    short: "A wreck leaves a sailor on an island. An unexpected host offers shelter.",
    ref: "Papyrus Hermitage 1115, lines 38–44. See also the introduction to Pereira and Rocha da Silva’s 2023 Portuguese edition, pp. 6–7.",
    url: "https://research.unl.pt/ws/portalfiles/portal/75853005/2023_Conto_do_Naufrago.pdf#page=18"
  },
  {
    id: "odyssey",
    title: "The Odyssey",
    place: "Ancient Greece",
    sub: "A sleeping passenger",
    motifs: ["boat", "shore"],
    copy: "Odysseus reaches Ithaca asleep. His Phaeacian hosts carry him from the ship in his bedding and leave his gifts by an olive tree. His voyage ends before he wakes.",
    prompt: "In your dream, did you feel in charge of where things were going, or carried along?",
    short: "Odysseus is asleep when others carry him ashore in Ithaca.",
    ref: "Homer, Odyssey, Book 13, lines 93–125. English translation by A. T. Murray, Perseus Digital Library.",
    url: "https://beta.perseus.tufts.edu/urn:cts:greekLit:tlg0012.tlg002.perseus-eng3:13.93/"
  },
  {
    id: "gilgamesh",
    title: "The Epic of Gilgamesh",
    place: "Ancient Mesopotamia",
    sub: "Birds above the flood",
    motifs: ["boat", "birds"],
    copy: "A boat settles on Mount Nimush after a flood. Its passenger sends out a dove, a swallow and a raven. The first two fly back. The raven finds the water falling and stays away.",
    prompt: "Was there a sign in your dream that things were changing?",
    short: "Birds fly from a stranded boat as the flood waters recede. One stays away.",
    ref: "Epic of Gilgamesh, Tablet XI, flood account. English translation by Maureen Gallery Kovacs, p. 3.",
    url: "https://www.sjsu.edu/people/cynthia.rostankowski/courses/HUM177AF17/Lecture%2001%20Epic%20of%20Gilgamesh%20-%20Tablet%20XI.pdf#page=3"
  }
]

/** The canonical note target for one story: one connection per dream per story, whichever device wrote it. */
export const connectionTarget = (story: StoryId) => ({ kind: "story" as const, story })

/** The one question a comparison asks about the dream. Nothing answers it but the reader. */
export const PAIR_QUESTION =
  "What feels familiar across the two stories? Where does your dream take a different turn?"

/**
 * What a connection is about: one story, or two different stories. A pair is
 * unordered: its key is the same whichever story the comparison began from,
 * so one dream holds one connection per pair.
 */
export const Subject = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("story"), story: StoryId }),
  Schema.Struct({ kind: Schema.Literal("pair"), story: StoryId, other: StoryId })
]).check(Schema.makeFilter((subject) => subject.kind !== "pair" || subject.story !== subject.other))
export type Subject = typeof Subject.Type

/** The canonical note key of a subject. This is the identity of its connection. */
export const subjectKey = (subject: Subject): NoteKey => noteKey(subject)

/** Every subject once: each story alone, then each pair in its own canonical order. */
export const SUBJECTS: ReadonlyArray<Subject> = [
  ...STORIES.map((story) => ({ kind: "story" as const, story: story.id })),
  ...STORIES.flatMap((first) => STORIES.filter((second) => first.id < second.id)
    .map((second) => ({ kind: "pair" as const, story: first.id, other: second.id })))
]
const BY_KEY = new Map<string, Subject>(SUBJECTS.map((subject) => [subjectKey(subject), subject]))

/** The subject behind a note key, if it is one of these. */
export const subjectOf = (key: string): Subject | undefined => BY_KEY.get(key)
/** Both stories of a subject, in its own order. */
export const storiesOf = (subject: Subject): ReadonlyArray<Story> =>
  STORIES.filter((story) => story.id === subject.story || ("other" in subject && story.id === subject.other))
/** How a subject is named: the story, or the two stories either side of a cross. */
export const titleOf = (subject: Subject): string => storiesOf(subject).map((story) => story.title).join(" × ")
/** The images every story of a subject carries. */
export const sharedMotifsOf = (subject: Subject): ReadonlyArray<Motif> =>
  MOTIFS.map((motif) => motif.id).filter((id) => storiesOf(subject).every((story) => story.motifs.includes(id)))

/** The stories that carry an image, in catalogue order. */
export const storiesWith = (motif: Motif): ReadonlyArray<Story> =>
  STORIES.filter((story) => story.motifs.includes(motif))

export const storyWith = (id: StoryId): Story | undefined => STORIES.find((story) => story.id === id)
