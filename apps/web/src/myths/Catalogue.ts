/**
 * The World Mythologies catalogue: a small, growing set of curated stories,
 * browsed by a short list of images, kept on this phone so browsing and
 * reading work offline. The catalogue is data: adding a story is writing its
 * id once in the id list and its entry once beside the others, and nothing
 * else changes. Ids never change once shipped, because stored notes are
 * keyed by them. Each entry is one telling of a passage, with
 * its citation and a link to the passage online. Nothing here says what a
 * story means: it stays in its own context and its relevance is left to the
 * reader.
 */
import { Schema } from "effect"
import { noteKey, type NoteKey } from "../../../../packages/domain/src/notes.ts"

/** The images the stories are browsed by. */
export const MOTIF_IDS = ["boat", "shore", "birds", "water", "flying", "fire"] as const
export const Motif = Schema.Literals(MOTIF_IDS)
export type Motif = typeof Motif.Type
const MOTIF_LABELS = {
  boat: "Boat",
  shore: "Shore",
  birds: "Birds",
  water: "Water",
  flying: "Flying",
  fire: "Fire"
} satisfies Record<Motif, string>
export const MOTIFS: ReadonlyArray<{ readonly id: Motif; readonly label: string }> =
  MOTIF_IDS.map((id) => ({ id, label: MOTIF_LABELS[id] }))

/** Ids never change, whatever a title or wording does later. */
export const STORY_IDS = [
  "shipwrecked-sailor",
  "odyssey",
  "gilgamesh",
  "manu-and-the-fish",
  "seven-days-at-sea",
  "izanagi-yomi",
  "crossing-from-tulan",
  "servant-on-the-raft",
  "daedalus-icarus",
  "voyage-of-bran",
  "maui-fishes-up-the-land",
  "water-bird",
  "sedna-and-the-fulmar",
  "hraesvelg",
  "prometheus-and-the-fire"
] as const
export const StoryId = Schema.Literals(STORY_IDS)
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
  /** What the link to the passage online is called, named for that source. */
  sourceLabel: Schema.String,
  /** The passage online. Opens only when the reader asks for it. */
  url: Schema.String.check(Schema.isPattern(/^https:\/\//))
})
export type Story = typeof Story.Type

/** Each story's fields but its id, under the id itself. Adding a story is one id above and one entry here. */
const STORY_ENTRIES = {
  "shipwrecked-sailor": {
    title: "The Shipwrecked Sailor",
    place: "Middle Kingdom Egypt · A sailor’s tale",
    sub: "A question on the island",
    motifs: ["boat", "shore"],
    copy: "A wave washes a sailor onto an island. When the ground shakes, he thinks another wave is coming. Instead, a great serpent approaches. It demands to know who brought him there and threatens him if he won’t answer. Once it hears his story, it tells him a ship from home will come.",
    prompt: "Did anything in your dream turn out differently from how it first appeared?",
    short: "A sailor mistakes the sound of a serpent for another wave. The creature that frightens him later brings news of home.",
    ref: "Papyrus Hermitage 1115, lines 38–44, 56–73 and 108–121. O Conto do Náufrago (2023), pp. 18–19, 22–24 and 30–31. Portuguese translation and notes by Ronaldo Gurgel Pereira, introduction by Thais Rocha da Silva and Pereira.",
    sourceLabel: "Open the Portuguese PDF at p. 18",
    url: "https://research.unl.pt/ws/portalfiles/portal/75853005/2023_Conto_do_Naufrago.pdf#page=18"
  },
  odyssey: {
    title: "The Odyssey",
    place: "Ancient Greece · Homer’s Odyssey",
    sub: "Home before waking",
    motifs: ["boat", "shore"],
    copy: "Odysseus sleeps through his arrival on Ithaca. The Phaeacians lift him out of the ship, sheet and rug and all, and lay him on the sand. They set his gifts beside an olive tree, away from the path. Then they sail away.",
    prompt: "If you remember arriving somewhere, what was the first thing you noticed?",
    short: "The Phaeacians carry a sleeping Odysseus onto the sand of his home island.",
    ref: "Homer, Odyssey, Book 13, lines 93–125, especially 113–125. English translation by A. T. Murray. Perseus Digital Library.",
    sourceLabel: "Read the passage",
    url: "https://beta.perseus.tufts.edu/urn:cts:greekLit:tlg0012.tlg002.perseus-eng3:13.93/"
  },
  gilgamesh: {
    title: "The Epic of Gilgamesh",
    place: "Ancient Mesopotamia · The Epic of Gilgamesh, Tablet XI",
    sub: "Three birds after the flood",
    motifs: ["boat", "birds"],
    copy: "Utanapishtim tells Gilgamesh how his boat came to rest on Mount Nimush. On the seventh day he sent out a dove. It found nowhere to land and returned. A swallow came back too. The raven saw the water receding and stayed away.",
    prompt: "Was there a sign in your dream that things were changing?",
    short: "Utanapishtim sends out three birds. The dove and swallow return to the boat. The raven does not.",
    ref: "Epic of Gilgamesh, Tablet XI, flood account. Utanapishtim tells Gilgamesh his story. English translation by Maureen Gallery Kovacs, electronic edition by Wolf Carnahan (1998), PDF p. 3.",
    sourceLabel: "Open the English PDF at p. 3",
    url: "https://www.sjsu.edu/people/cynthia.rostankowski/courses/HUM177AF17/Lecture%2001%20Epic%20of%20Gilgamesh%20-%20Tablet%20XI.pdf#page=3"
  },
  "manu-and-the-fish": {
    title: "Manu and the Fish",
    place: "Vedic India · Śatapatha Brāhmaṇa",
    sub: "The fish Manu raised",
    motifs: ["boat", "water"],
    copy: "A small fish slips into Manu’s hands as he washes. It asks for protection from bigger fish and promises to save him from a flood. Manu keeps it in a jar, then a pit. Once it is large, he takes it to sea. When the waters rise, he ties his ship to its horn and the fish leads him to a mountain.",
    prompt: "Did you look after anything, or did anything look after you?",
    short: "Manu shelters a little fish. When the flood comes, that fish tows his ship to a mountain.",
    ref: "Śatapatha Brāhmaṇa 1.8.1.1–6. Julius Eggeling, trans., Sacred Books of the East, vol. XII, Part I (Oxford, 1882). The fish in this passage of the Vedic ritual text goes unnamed.",
    sourceLabel: "Read the passage",
    url: "https://www.wisdomlib.org/hinduism/book/satapatha-brahmana-english/d/doc63144.html"
  },
  "seven-days-at-sea": {
    title: "The Mahājanaka Jātaka",
    place: "Buddhist tradition · A Pāli Jātaka",
    sub: "Seven days at sea",
    motifs: ["boat", "water"],
    copy: "In this story of a former life of the Buddha, Prince Mahājanaka swims for seven days after a shipwreck. Maṇimekhalā, guardian of the sea, asks why he keeps swimming when he may never reach land. He answers that he can still make the effort. She carries him to a mango grove at Mithilā.",
    prompt: "Was there anything you kept trying in the dream? What was that like?",
    short: "After seven days in the water, Mahājanaka is still swimming. The guardian of the sea asks him why.",
    ref: "Mahājanaka-Jātaka, no. 539, The Jātaka, vol. VI, pp. 22–24. E. B. Cowell and W. H. D. Rouse (1907). This episode ends before the question of who will rule Mithilā is settled.",
    sourceLabel: "Open the chapter",
    url: "https://vellumandveil.com/buddhism/the-jataka-6/no-539"
  },
  "izanagi-yomi": {
    title: "The Flight from Yomi",
    place: "Japan · Kojiki, 712",
    sub: "A flame in Yomi",
    motifs: ["fire"],
    copy: "Izanagi follows his wife Izanami into Yomi, the land of the dead. She asks him not to look while she seeks leave to return. He lights a tooth from his comb and looks. As he flees, three peaches turn back the forces pursuing him. Izanami follows him herself. He blocks the pass with a boulder. Across it they say farewell.",
    prompt: "What, if anything, stayed with you when you woke?",
    short: "Izanami asks Izanagi not to look. He lights a flame and looks. They part on opposite sides of a boulder.",
    ref: "Kojiki (Records of Ancient Matters), §IX, “The Land of Hades”, translated by Basil Hall Chamberlain (1882). The heading uses Chamberlain’s term for Yomi.",
    sourceLabel: "Open section IX",
    url: "https://en.wikisource.org/wiki/Kojiki_%28Chamberlain%2C_1882%29/Section_9"
  },
  "crossing-from-tulan": {
    title: "The Crossing from Tulan",
    place: "K’iche’ Maya · Popol Wuj (Popol Vuh), Guatemala",
    sub: "Stones, sand and a crossing",
    motifs: ["water", "fire"],
    copy: "At Tulan, when rain and hail put out the fires, Tohil gives the ancestors fire again. Later the account pauses over a crossing. How did they get across the sea? The water parted, it says, and they walked on stones in the sand. The names they gave the place remember the stones and the sand.",
    prompt: "If there was a place in your dream, what do you remember about it?",
    short: "The ancestors cross on stones in the sand as the water divides. The telling leaves a question about how they made it across.",
    ref: "Popol Wuj, K’iche’ Maya sacred history. Allen J. Christenson, Popol Vuh, Mesoweb edition (2007), pp. 195–199 and 206. Compare Luis Enrique Sam Colop’s annotated Spanish translation, PDF p. 150, note 243.",
    sourceLabel: "Open the English PDF at p. 206",
    url: "https://www.mesoweb.com/publications/Christenson/PopolVuh.pdf#page=206"
  },
  "servant-on-the-raft": {
    title: "The Shipwrecked Servant",
    place: "China · The Eight Daoist Immortals, retold by E. T. C. Werner",
    sub: "A raft for one",
    motifs: ["boat", "water"],
    copy: "The Eight Immortals can walk on waves. Lan Caihe notices that the servant carrying their gifts cannot, so Cao Guojiu makes him a raft. A storm tips it over. A messenger takes their demand for his return to the Dragon King. Only after a battle and the intervention of other deities does the king return the servant and the gifts.",
    prompt: "Did anyone in the dream need help getting somewhere?",
    short: "The Immortals walk on water. Their servant needs a raft. When a storm overturns it, a messenger carries their demand for his return.",
    ref: "E. T. C. Werner, Myths and Legends of China (1922), ch. VII, “The Shipwrecked Servant” and “A Battle and its Results”, pp. 214–216. Werner names no source for this particular episode. His Lan Ts’ai-ho and Ts’ao Kuo-chiu appear here as Lan Caihe and Cao Guojiu.",
    sourceLabel: "Read the passage",
    url: "https://www.gutenberg.org/cache/epub/15250/pg15250-images.html#d0e3526"
  },
  "daedalus-icarus": {
    title: "Daedalus and Icarus",
    place: "Greek story · Ovid’s Roman retelling",
    sub: "Between the sea and the sun",
    motifs: ["flying"],
    copy: "On Crete, Daedalus binds feathers with thread and wax. His hands tremble as he fits wings to his son. He warns Icarus that the sea can weigh the wings down and the sun can melt the wax. For a while the boy follows. Then the joy of flying draws him higher. The wax softens and he falls into the sea.",
    prompt: "If you remember moving in your dream, how did it feel?",
    short: "Daedalus shows his son a path between the waves and the sun. Delighted by flight, Icarus climbs until the wax gives way.",
    ref: "Ovid, Metamorphoses 8.183–235 (Latin line numbers). English translation by Brookes More (1922). Perseus Digital Library.",
    sourceLabel: "Read the passage",
    url: "https://www.perseus.tufts.edu/hopper/text?doc=Perseus%3Atext%3A1999.02.0028%3Abook%3D8%3Acard%3D183"
  },
  "voyage-of-bran": {
    title: "The Voyage of Bran",
    place: "Medieval Ireland · Immram Brain",
    sub: "A chariot on the waves",
    motifs: ["boat", "birds"],
    copy: "A woman sings to Bran of birds in a tree full of blossom and calls him to sea. He sails with three companies of nine. Two days and two nights later, a chariot approaches across the waves. Its rider, Manannán, sings to Bran. Where Bran sees the sea, Manannán sees a plain in flower.",
    prompt: "Was there anything in your dream that might have looked different to someone else?",
    short: "Bran rows across the sea. To Manannán, approaching in his chariot, the same stretch is a flowering plain.",
    ref: "Immram Brain, edited and translated by Kuno Meyer, The Voyage of Bran Son of Febal, vol. 1 (1895), §§7, 30–34. The woman’s song and the meeting at sea come from different parts of the tale.",
    sourceLabel: "Read the parallel text at §32",
    url: "https://iso.ucc.ie/Immram-brain/Immram-brain-text.html#Section_32"
  },
  "maui-fishes-up-the-land": {
    title: "Māui Fishes Up the Land",
    place: "Māori · Aotearoa New Zealand · One telling of Te Ika-a-Māui",
    sub: "The fish that stirred beneath the canoe",
    motifs: ["boat", "water"],
    copy: "From his brothers’ canoe, Māui catches his hook in the doorway of a house beneath the sea. As he chants and pulls, a great fish rises. He asks his brothers to wait while he goes to make an offering. They cut into the fish too soon. The gods are angered and the fish thrashes. In this telling, its movements shape the hills and valleys of Te Ika-a-Māui, the North Island.",
    prompt: "If the landscape in your dream changed, what did you notice?",
    short: "Māui asks his brothers to wait for an offering. They cut the catch too soon. The great fish moves, and the land takes shape.",
    ref: "One telling published in English by George Grey in Polynesian Mythology (1855), “The Legend of Maui”, pp. 39–45. Māori accounts of the land and the canoe vary by region.",
    sourceLabel: "Open the book at p. 39",
    url: "https://archive.org/details/polynesianmythol00grey/page/39/mode/1up"
  },
  "water-bird": {
    title: "The Water-Bird",
    place: "Yorùbá folktale · Nigeria · Ogumefu’s English collection",
    sub: "Why the bird stands on one leg",
    motifs: ["birds", "water"],
    copy: "Why does the water-bird stand on one leg? It swallowed the king of the crabs. The crabs plan to seize the bird by its pink legs. A water-rat overhears and suggests a trick. The bird tucks one leg away. The crabs look up at a very tall bird with one leg and walk right past.",
    prompt: "Did anything in your dream make you look twice?",
    short: "The crabs know their enemy by its pink legs. On a water-rat’s advice the bird tucks one away, and the crabs pass it by.",
    ref: "M. I. Ogumefu, Yoruba Legends (1929), ch. XIII, “The Water-Bird”, pp. 20–21. This English collection names no individual teller here. Its preface judges stories by a Christian standard.",
    sourceLabel: "Read the chapter",
    url: "https://vellumandveil.com/african-traditions/yl/xiii-the-water-bird"
  },
  "sedna-and-the-fulmar": {
    title: "Sedna and the Fulmar",
    place: "Inuit · Baffin Island · One account published by Franz Boas",
    sub: "Sedna asks to go home",
    motifs: ["boat", "birds"],
    copy: "Sedna asks her father to take her home after the fulmar who married her breaks his promises. Her father kills the fulmar, and the other birds raise a storm as they follow the boat. He throws Sedna into the sea and cuts her fingers as she clings to the boat. From the pieces come whales and seals. Sedna gets back aboard and reaches land.",
    prompt: "What, if anything, would you like to remember from your dream?",
    short: "Sedna asks to go home. In the storm her father turns against her. In this telling she survives the crossing.",
    ref: "Franz Boas, “Sedna and the Fulmar” (1888), pp. 583–585, first prose account. Boas credits the Oqomiut and Akudnirmiut, in his spelling. This excerpt stops at the return to shore. The song that follows tells a different ending.",
    sourceLabel: "Read the passage",
    url: "https://www.gutenberg.org/files/42084/42084-h/42084-h.htm#social_religion_sedna"
  },
  "hraesvelg": {
    title: "Hræsvelgr",
    place: "Medieval Iceland · Snorri Sturluson’s Prose Edda",
    sub: "Where does the wind come from?",
    motifs: ["birds", "flying"],
    copy: "Gangleri asks how the wind can stir the sea and fan a fire when nobody can see it. Hárr tells him of Hræsvelgr, a giant in eagle feathers who sits at the northern edge of the sky. When he spreads his wings to fly, the wind rises beneath them.",
    prompt: "Did your dream have a force you could feel but never see?",
    short: "Gangleri wonders where wind comes from. Hárr tells of a giant whose outspread wings send it across the world.",
    ref: "Snorri Sturluson, Prose Edda, Gylfaginning XVIII, translated by Arthur Gilchrist Brodeur (1916), p. 32. Hárr answers Gangleri in prose and then quotes a verse.",
    sourceLabel: "Open the scan and transcription at p. 32",
    url: "https://en.wikisource.org/wiki/Page:The_Prose_Edda_%281916_translation_by_Arthur_Gilchrist_Brodeur%29.pdf/64"
  },
  "prometheus-and-the-fire": {
    title: "Prometheus and the Fire",
    place: "Ancient Greece · Hesiod’s Works and Days",
    sub: "Fire in a fennel stalk",
    motifs: ["fire"],
    copy: "Angry at being tricked by Prometheus, Zeus hides fire from people. Prometheus steals it back for them. He carries the fire inside a hollow stalk of fennel, unseen by Zeus.",
    prompt: "If something disappeared or came back in your dream, what do you remember about that moment?",
    short: "Zeus hides fire from people. Prometheus steals it back and carries it in a fennel stalk.",
    ref: "Hesiod, Works and Days, lines 47–52. English translation by Hugh G. Evelyn-White (1914). Perseus Digital Library, passage beginning at line 42.",
    sourceLabel: "Read the passage",
    url: "https://beta.perseus.tufts.edu/urn:cts:greekLit:tlg0020.tlg002.perseus-eng2:42/"
  }
} satisfies Record<StoryId, Omit<Story, "id">>

export const STORIES: ReadonlyArray<Story> = STORY_IDS.map((id) => ({ id, ...STORY_ENTRIES[id] }))

/**
 * Stories held from the browse while their retelling is reviewed. They keep
 * their ids and entries, so every note and draft keyed by them stays where it
 * is. Until a story is released it is not offered, counted or compared.
 */
const HELD_IDS = ["crossing-from-tulan", "maui-fishes-up-the-land", "sedna-and-the-fulmar"] as const satisfies ReadonlyArray<StoryId>
const HELD: ReadonlySet<StoryId> = new Set(HELD_IDS)
export const isHeld = (story: StoryId): boolean => HELD.has(story)

/** The stories the browse offers: every story not held for review, in catalogue order. */
export const BROWSABLE_STORIES: ReadonlyArray<Story> = STORIES.filter((story) => !isHeld(story.id))

/**
 * What a retelling contains that a reader may want to know before it is
 * shown. Only the stories that need one are listed, and their retelling
 * waits behind a closed disclosure. A held story's note is here too, ready
 * for the day it is released.
 */
const CONTENT_NOTES: Partial<Record<StoryId, string>> = {
  "shipwrecked-sailor": "Shipwreck and a threat",
  gilgamesh: "Flood",
  "manu-and-the-fish": "Flood",
  "seven-days-at-sea": "Shipwreck",
  "izanagi-yomi": "Death and pursuit",
  "servant-on-the-raft": "Storm and battle",
  "daedalus-icarus": "A fall into the sea",
  "sedna-and-the-fulmar": "Family violence and injury"
}
export const contentNote = (story: StoryId): string | undefined => CONTENT_NOTES[story]

/** The one question a comparison asks about the dream. Nothing answers it but the reader. */
export const PAIR_QUESTION =
  "What stands out in each story? Does either bring anything from your dream to mind?"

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

/**
 * The subject behind a note key, parsed rather than listed: anything outside
 * the catalogue is undefined. A pair's stored key is in canonical order, so
 * one key holds whichever story the comparison began from.
 */
export const subjectOf = (key: string): Subject | undefined => {
  const parts = key.split(":")
  const [kind, first, second] = parts
  if (kind === "story" && parts.length === 2 && Schema.is(StoryId)(first)) return { kind: "story", story: first }
  if (kind === "pair" && parts.length === 3 && Schema.is(StoryId)(first) && Schema.is(StoryId)(second) && first < second) {
    return { kind: "pair", story: first, other: second }
  }
  return undefined
}
/** Both stories of a subject, in its own order. */
export const storiesOf = (subject: Subject): ReadonlyArray<Story> =>
  STORIES.filter((story) => story.id === subject.story || ("other" in subject && story.id === subject.other))
/** How a subject is named: the story, or the two stories either side of a cross. */
export const titleOf = (subject: Subject): string => storiesOf(subject).map((story) => story.title).join(" × ")
/** The images every story of a subject carries. */
export const sharedMotifsOf = (subject: Subject): ReadonlyArray<Motif> =>
  MOTIFS.map((motif) => motif.id).filter((id) => storiesOf(subject).every((story) => story.motifs.includes(id)))

/** The browsable stories that carry an image, in catalogue order. A held story is not counted. */
export const storiesWith = (motif: Motif): ReadonlyArray<Story> =>
  BROWSABLE_STORIES.filter((story) => story.motifs.includes(motif))

/** The other browsable stories with at least one image in common, in catalogue order. Never a held story. */
export const storiesSharing = (story: Story): ReadonlyArray<Story> =>
  BROWSABLE_STORIES.filter((other) => other.id !== story.id && other.motifs.some((motif) => story.motifs.includes(motif)))
