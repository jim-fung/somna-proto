/**
 * The World Mythologies catalogue: a small, growing set of curated stories,
 * browsed by a short list of images, kept on this phone so browsing and
 * reading work offline. The catalogue is data: adding a story is writing its
 * id once in the id list and its entry once beside the others, and nothing
 * else changes. Ids never change once shipped, because stored notes are
 * keyed by them. Each entry is an original retelling of one passage, with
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
  "hraesvelg"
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
    url: "https://www.sjsu.edu/people/cynthia.rostankowski/courses/HUM177AF17/Lecture%2001%20Epic%20of%20Gilgamesh%20-%20Tablet%20XI.pdf#page=3"
  },
  "manu-and-the-fish": {
    title: "Manu and the Fish",
    place: "Vedic India, as recorded in the Śatapatha Brāhmaṇa",
    sub: "Saved by the fish he reared",
    motifs: ["boat", "water"],
    copy: "While washing his hands, Manu finds a little fish that begs to be reared, promising to save him from a coming flood. He keeps it first in a jar, then a pit, then the sea, where it grows huge. When the waters rise he boards a ship; the fish tows it to the northern mountain. As the water sinks, Manu climbs down alone.",
    prompt: "Did you look after anything, or did anything look after you?",
    short: "A little fish asks to be reared, then saves its keeper from a flood. It tows his ship to a mountain.",
    ref: "Śatapatha Brāhmaṇa, Kanda I, Adhyāya 8, Brāhmaṇa 1, paragraphs 1–6. English translation by Julius Eggeling, Sacred Books of the East, vol. 12, Part 1 (Oxford, 1885).",
    url: "https://www.wisdomlib.org/hinduism/book/satapatha-brahmana-english/d/doc63144.html"
  },
  "seven-days-at-sea": {
    title: "The Mahājanaka Jātaka",
    place: "Buddhist (Pāli tradition), India, as recorded in the Jātaka collection",
    sub: "Seven days swimming for an unseen shore",
    motifs: ["boat", "water"],
    copy: "A prince sails for the golden land to raise the fortune that will win back his father's throne. Mid-ocean, the ship breaks apart and everyone aboard is lost but him. For seven days he swims, until a goddess whose charge is the sea sees him, questions him, and carries him through the air to a city whose crown is waiting.",
    prompt: "What did you keep doing even when you could not tell whether it was working?",
    short: "His ship breaks up mid-ocean and all aboard are lost but him. Seven days he swims alone; on the seventh, heaven notices.",
    ref: "The Jātaka, or Stories of the Buddha's Former Births, vol. VI, ed. E. B. Cowell, translated by E. B. Cowell and W. H. D. Rouse (Cambridge University Press, 1907), No. 539: Mahājanaka-Jātaka, pp. 22–24.",
    url: "https://sacred-texts.com/bud/j6/j6005.htm"
  },
  "izanagi-yomi": {
    title: "The Flight from Yomi",
    place: "Japan, as recorded in the Kojiki (712)",
    sub: "The rock behind him",
    motifs: ["fire"],
    copy: "Izanagi follows his dead wife into Yomi, the land of the dead. He lights one small flame, sees what she has become, and runs. A head-dress and a comb thrown behind him become grapes and bamboo shoots, and peaches at the pass hold off her pursuers, until he hauls a great rock up and blocks the way between the living and the dead.",
    prompt: "When your dream ended, what did you carry out of it, and what stayed behind?",
    short: "A god flees the land of the dead and hauls a rock across the pass, closing the way he came.",
    ref: "The Kojiki (Record of Ancient Matters), Part II, \"The Land of Hades\". English translation by Basil Hall Chamberlain, 1882.",
    url: "https://www.sacred-texts.com/shi/kojiki.htm"
  },
  "crossing-from-tulan": {
    title: "The Crossing from Tulan",
    place: "K'iche' Maya, Guatemala, as recorded in the Popol Vuh",
    sub: "Out of Tulan, over a sea that opens",
    motifs: ["water", "fire"],
    copy: "The first ancestors receive their gods at Tulan, the place of seven caves, where cold, hunger and a confusion of tongues wear them down. They set out under Tohil, who gives them fire, cross many mountains, and pass through a sea that opens for them. At a mountain they call Hacavitz they rest, and there, at last, they see the sun rise.",
    prompt: "In your dream, were you setting out, arriving, or still on the way?",
    short: "Cold and confusion drive the ancestors out of Tulan. The sea opens before them, and they find their first sun on a mountain.",
    ref: "Popol Vuh, the migration of the ancestors from Tulan (K'iche' text, Part 3 in modern editions). English rendering followed: Lewis Spence, The Popol Vuh: The Mythic and Heroic Sagas of the Kichés of Central America (London: David Nutt, 1908), pp. 25–26.",
    url: "https://archive.org/download/popolvuhmythica00spengoog/popolvuhmythica00spengoog_djvu.txt"
  },
  "servant-on-the-raft": {
    title: "The Shipwrecked Servant",
    place: "Han Chinese, China, as recorded by E. T. C. Werner",
    sub: "A raft in mid-ocean",
    motifs: ["boat", "water"],
    copy: "Eight Immortals cross the sea to a god's birthday, walking on the water while their servant follows behind with the gifts. He cannot follow, so one of the Eight makes him a raft from a cypress plank. Mid-ocean a typhoon breaks it up, and servant and gifts go under. In the Dragon-king's palace below, the Immortals demand their man back, and at last he and the gifts are restored.",
    prompt: "Did anyone notice when you fell behind, or did you find your own way through?",
    short: "The others walk on the waves; the servant rides a raft. When it sinks, they go and ask the sea's king for him back.",
    ref: "E. T. C. Werner, Myths and Legends of China (London: George G. Harrap & Co., 1922), Chapter VII, \"Myths of the Waters\", sections \"The Shipwrecked Servant\" and \"A Battle and its Results\", pp. 214–216. The tale is Werner's own retelling; he names no Chinese source for it.",
    url: "https://www.gutenberg.org/cache/epub/15250/pg15250-images.html"
  },
  "daedalus-icarus": {
    title: "Daedalus and Icarus",
    place: "Greek myth, as retold by the Roman poet Ovid, Imperial Rome",
    sub: "Wings of feather and wax",
    motifs: ["flying"],
    copy: "Trapped on an island by King Minos, the craftsman Daedalus can see no way out by land or sea, so he makes two pairs of wings from feathers and wax. He and his young son Icarus fly away together. Warned to keep a middle course, Icarus climbs instead, until the sun softens the wax and he falls into the sea.",
    prompt: "In your dream, was there anything holding you up, and how sure were you of it?",
    short: "Father and son escape on waxed feathers. The son climbs too high; the wax softens, and he falls.",
    ref: "Ovid, Metamorphoses, Book 8, lines 183–235 (section \"Daedalus et Icarus\"). Brookes More, Ed. Ovid. Metamorphoses. Boston. Cornhill Publishing Co. 1922. Perseus Digital Library.",
    url: "https://www.perseus.tufts.edu/hopper/text?doc=Perseus%3Atext%3A1999.02.0028%3Abook%3D8%3Acard%3D183"
  },
  "voyage-of-bran": {
    title: "The Voyage of Bran",
    place: "Medieval Irish, Ireland, as recorded in the Book of the Dun Cow (c. 1100)",
    sub: "A chariot rider on the waves",
    motifs: ["boat", "birds"],
    copy: "Bran puts to sea with twenty-seven companions, nine in each of three crews. After two days and nights a chariot comes driving toward them over the water, and its rider names himself Manannán, son of Ler. The waves Bran rows through are, from the chariot, a level plain in flower. The song that had first called him to sea promised an island where birds sing in a blossoming tree.",
    prompt: "Was there anything in your dream that might have looked different to someone else?",
    short: "A chariot rides the waves to meet Bran's boat. To the rider, the sea is a plain in flower.",
    ref: "Kuno Meyer (ed. and trans.), The Voyage of Bran Son of Febal to the Land of the Living: An Old Irish Saga, vol. 1, Grimm Library no. 4 (London: David Nutt, 1895), sections 32–33, pp. 16–17; the bird quatrain is section 7, p. 6.",
    url: "https://archive.org/details/voyageofbransono01meye/page/n39/mode/1up"
  },
  "maui-fishes-up-the-land": {
    title: "Māui Fishes Up the Land",
    place: "Māori, New Zealand, as recorded by Sir George Grey in Polynesian Mythology (1855)",
    sub: "The great fish that became the North Island",
    motifs: ["boat", "water"],
    copy: "Māui stows away in his brothers' canoe and lures them far out to sea, beyond sight of land. He baits his enchanted hook with his own blood and casts it; it sinks to the floor of the ocean and catches in the doorway of a sunken house. When he hauls, a great fish rises — the land that becomes the North Island. His brothers' knives carve its hills and valleys.",
    prompt: "Did anything come up only after great effort — and what became of it afterwards?",
    short: "Far from shore, Māui hauls a great fish up from the sea floor: the island. His brothers' knives give it hills and valleys.",
    ref: "Sir George Grey, Polynesian Mythology and Ancient Traditional History of the New Zealand Race, as Furnished by Their Priests and Chiefs (London: John Murray, 1855), chapter \"The Legend of Maui\", pp. 42–45.",
    url: "https://archive.org/download/polynesianmythol00grey/polynesianmythol00grey_djvu.txt"
  },
  "water-bird": {
    title: "The Water-Bird",
    place: "Yoruba, Nigeria, as recorded by M. I. Ogumefu",
    sub: "Hiding one leg from the crabs",
    motifs: ["birds", "water"],
    copy: "A water-bird swallows the king of the crabs, and the crab tribe swears revenge: the bird's legs are pink, so it can always be found, and those legs will be taken. A water-rat overhears the plot and shares a trick — hold one leg tucked away. When the crabs pass, they see only a tall, one-legged stranger, and leave him alone.",
    prompt: "Was there anything in your dream you kept out of sight, and who, if anyone, noticed it?",
    short: "A bird hides half of itself to survive its enemies. The crabs look at a one-legged stranger and walk on.",
    ref: "M. I. Ogumefu, Yoruba Legends (London: The Sheldon Press, 1929), chapter XIII, \"The Water-Bird\", pp. 20–21.",
    url: "https://sacred-texts.com/book/yoruba-legends/xiii-the-water-bird"
  },
  "sedna-and-the-fulmar": {
    title: "Sedna and the Fulmar",
    place: "Inuit, Cumberland Sound and Davis Strait, Baffin Island (Nunavut, Canada), as recorded by Franz Boas in 1888",
    sub: "The girl whose fingers became the whales and seals",
    motifs: ["boat", "birds"],
    copy: "A girl follows a fulmar bird over the sea and finds his home far poorer than promised. Her father takes her back by boat, but the fulmars raise a storm and her father casts her overboard. As she clings to the boat's edge, her father cuts away her fingers, and each swims off as a whale or a seal. She and her father end below the sea, where she rules.",
    prompt: "In your dream, were you holding on to something, or letting it go?",
    short: "A girl is cast from a boat in a storm; her cut-away fingers swim off as whales and seals.",
    ref: "Franz Boas, \"The Central Eskimo\", in Sixth Annual Report of the Bureau of Ethnology to the Secretary of the Smithsonian Institution, 1884–'85, Washington, 1888, section \"Sedna and the Fulmar\", pp. 583–585. Reproduced as Project Gutenberg ebook #42084.",
    url: "https://www.gutenberg.org/files/42084/42084-h/42084-h.htm#social_religion_sedna"
  },
  "hraesvelg": {
    title: "Hræsvelgr",
    place: "Norse, Iceland, as recorded in the Prose Edda (thirteenth century)",
    sub: "The giant whose wings make the wind",
    motifs: ["birds", "flying"],
    copy: "At the far northern edge of the sky a giant sits in the shape of an eagle. When he spreads his wings to fly, the wind lifts from beneath them and travels over all the world of people. No one ever sees the wind itself.",
    prompt: "Did your dream have a force you could feel but never see?",
    short: "An eagle-shaped giant sits at heaven's northern edge. The wind is what his wings do.",
    ref: "Snorri Sturluson, The Prose Edda, Gylfaginning, section XVIII (\"Whence comes the wind?\"), p. 32. English translation by Arthur Gilchrist Brodeur, The American-Scandinavian Foundation, New York, 1916.",
    url: "https://archive.org/details/proseedda00snor/page/32/mode/2up"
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
