# Somna V2 coverage · 20 December 2026

**Self-reflection and World Mythologies passed the local T15 checks in two Canary profiles. The library has 15 stories, including 12 available to readers. Three await cultural review. All 25 V2-specific Android checks passed across five sessions. Shared checks, iPhone testing and publication decisions remain open.**

| Area | Verified locally | Still open |
| --- | --- | --- |
| [Notes](../apps/web/src/notes/Notes.ts) | Saving after a conflict, encrypted draft recovery, purge and clear preview | Session expiry, interrupted recovery and storage pressure |
| [Self-reflection](../apps/web/src/notes/Reflection.ts) | Personal and Jungian prompts, feelings, handoff to the library | Extended suspension and reboot |
| [World Mythologies](../apps/web/src/myths/Mythologies.ts) | Offline browsing, story and pair notes, source link privacy | Cultural consultation, permissions review and product owner sign-off |
| [Logbook](../apps/web/src/pages/LogbookPage.ts) | Conflict links, loading, failure, search and paging | Spoken navigation with TalkBack and VoiceOver |
| [Motif art](../packages/ui/src/MotifArt.ts) | Three themes, narrow layout, enlarged text, virtual screen reader | Native screen readers and phone text scaling |

## Android trial scope · 20 December 2026

The [Android trial](android-phone-trial.html) uses one handset. The 21 scenarios that required two physical phones have been removed from the checklist and sign-off requirements. They were never run. The two-profile results below remain the evidence for concurrent edits and conflict resolution.

The Android trial covered all 18 V2 P0 checks and seven P1 checks across builds through `4c3d96d`. The final session verified over-limit drafts and all 12 live source links. Saves in that session were local because the trial account was signed out.

## T15 verification on 19 December 2026

Two disposable Google Chrome Canary 162 profiles on macOS used one synthetic account on a loopback Bun server. Both upgraded from journal migration 12 to 13. The checks exercised an offline service worker and the browser database. The profiles ran headless. That pass did not exercise a physical handset, Home Screen installation or native assistive technology.

| Check | Observations |
| --- | --- |
| Build and upgrade | `bun run check` and `bun run build` passed. A waiting update took over after the old pages closed. Both profiles listed 25 existing dreams across two pages. |
| Offline editing | A full offline browser restart recovered drafts and saved notes across personal and Jungian prompts, single stories and comparisons. Waking was exercised with and without feelings. Reversing the story pair reopened the same draft. A simulated draft write failure displayed a warning and left the words editable. |
| Concurrent edits | Both Logbooks showed a link to the right section after conflicting offline edits. Choosing the current or alternate version cleared the marker on both profiles. An edit against a deletion also presented both choices. An open draft survived a restart after choosing a version and could still be saved after sync acknowledged the choice. A later independent change still required confirmation. |
| Deletion | Permanent removal on one profile removed the other profile’s dream, three linked notes, local draft and conflict marker. The database check used copies of the disposable journal and its write-ahead log. |
| Search and paging | Searching narrowed the list to one result. Loading, a simulated storage failure and a search with no matches showed no conflict link. Reset restored the first 24 entries and the older page held the remaining one. |
| Navigation | An ordinary dream link opened both sections collapsed. The Jungian lens button opened and scrolled to World Mythologies, kept keyboard focus on the button and preserved both drafts. |
| Source privacy | Browsing made no external requests. Clicking a source opened a new tab without an opener or referrer. The intercepted GET contained the fixed citation address and no journal data. A local reply stood in for the publisher. |
| Clear this phone | The preview counted two local drafts and one unsynced saved note. Delaying a draft update until after the preview changed its contents without changing the count. Confirmation stopped and asked for another review. |
| Layout | At 320 CSS pixels with 200% root text, a thumbnail left about 20 px for a story title. Stacking the thumbnail restored about 129 px. All three themes passed at normal and double text size. Banners retained their aspect ratios, chips wrapped and the page had no horizontal overflow or CSP errors. |
| Accessibility | Guidepup’s virtual screen reader included ✓ in the saved prompt’s button name. Decorative SVGs were hidden and silent. Native pronunciation of the check mark is unverified. |
| Catalogue changes | A scratch build removed one story. Its saved connection and comparison disappeared from the list while the dream stayed usable. Both notes returned with the original catalogue. A story with no shared image offered all 12 other stories in the reduced catalogue. |

### Changes verified during the pass

- `94656d0` lets an open draft follow the chosen conflict version through sync. Another edit still prompts a choice between keeping the draft and using the saved note.
- `0b39589` adds [local draft storage](../packages/database/browser/draftStore.ts) in migration 13. Only saved notes sync. Drafts are encrypted per account and cleared on save, removal or permanent dream deletion.
- `f51bd69` stacks thumbnails when enlarged text leaves too little room for titles.
- `59f04e8` counts note drafts in the clear preview and checks for changes to their contents before clearing.

## What is in place

**Notes.** A note about a dream is stored as one item in the journal database's trainer collection, beside the dream's own linked data, under the same encryption and conflict rule as the rest of the journal, so there is no new wire format. Its id is a hash of the dream id and a canonical key: nothing about its content can be read from the id, and the id check refuses a note that has been moved to another dream. When a note is read, the model is validated again — a header that disagrees with the item, a creation time that does not match, or content the note rule refuses marks the item unreadable, and an unreadable note is never shown. When two devices have written two answers to one note, the server keeps one and sets the other aside; only the person chooses which to keep. Removing a dream removes its notes with it.

**Self-reflection and the Jungian lens.** Six prompts in two layers: waking feelings, day residue and associations first, then an optional Jungian lens — shadow, archetypes and ancestry — opened only on request. The waking prompt offers four feelings (Calm, Uneasy, Curious, Awe) to choose alongside words. Every prompt keeps its own draft and its own base stamp, frozen when the draft began, so a save built on a note that has moved on is refused rather than written over, and the person's draft survives. A conflict on a reflection prompt is settled where it was written; a conflict on a story connection is left to World Mythologies. A button hands over to the sibling section, which the dream page opens.

**World Mythologies.** The app stores the readings and citations locally. Choose an image to browse. A comparison offers other available stories with an image in common. If none share one, the reader can choose any other available story. These are navigation choices. They do not imply shared beliefs or assign a meaning to the dream. The selected image appears on browse rows. Comparison choices show a shared image where possible. One note belongs to each story or unordered pair per dream.

**Logbook marker.** The Logbook lists both sections as entries that open on a saved dream the reader chooses; the address carries only the opaque dream id and the section word, never note content. An entry whose dream holds a note with two versions shows one line saying so, with a link to the section — Self-reflection for a prompt, World Mythologies for a story or a pair — where the choice is made.

**Motif art.** Three wide banners drawn as SVG over the palette's colour variables — the reflection shore, the lens crossing and the library hills — plus a square scene and a line glyph for each of the six images. The stars come out in the darker themes and the birds in Daylight. The drawings carry no text and are hidden from assistive technology, and they are built from SVG presentation attributes only, so nothing depends on inline styles.

**Draft durability.** The [draft writer](../apps/web/src/notes/Drafts.ts) waits for 400 ms of quiet and also tries to flush when the page is hidden. Force-quitting before the write finishes can lose the latest edits. A storage warning means the current draft may exist only in the open editor. Clearing this phone removes drafts, and synced backups cannot restore them.

## Library

### Editorial pass on 19 December 2026

The [catalogue](../apps/web/src/myths/Catalogue.ts) keeps all 14 original IDs, titles and motif assignments. The [reader](../apps/web/src/myths/Mythologies.ts) offers 12 stories for new connections. The three held entries are still in the distributed catalogue, so the hold controls what the interface displays. If a rights or community decision requires removing prose from the bundle, keep the IDs, titles and note access independently of that prose.

Titles below link to the cited editions. Somna uses its own English wording for full readings and comparisons. A citation identifies the version used. It does not imply endorsement.

**Reading length.** Aim for two to four short sentences. Use more when needed to preserve accuracy, a character’s agency, the sequence of events or cultural context. Keep the two-line comparison brief and faithful to the same passage.

| Reading | In reader | Source and locator | Editorial decision |
| --- | --- | --- | --- |
| [The Shipwrecked Sailor](https://research.unl.pt/ws/portalfiles/portal/75853005/2023_Conto_do_Naufrago.pdf#page=18) | Available | Papyrus Hermitage 1115, lines 38–44, 56–73 and 108–121. O Conto do Náufrago (2023), pp. 18–19, 22–24 and 30–31. Portuguese translation and notes by Ronaldo Gurgel Pereira, introduction by Thais Rocha da Silva and Pereira. | Contrast the first threat and later reassurance. Include the encounter beyond the wreck. |
| [The Odyssey](https://beta.perseus.tufts.edu/urn:cts:greekLit:tlg0012.tlg002.perseus-eng3:13.93/) | Available | Homer, Odyssey, Book 13, lines 93–125, especially 113–125. English translation by A. T. Murray. Perseus Digital Library. | Separate the sleeping passenger on the sand from the gifts at the tree. |
| [The Epic of Gilgamesh](https://www.sjsu.edu/people/cynthia.rostankowski/courses/HUM177AF17/Lecture%2001%20Epic%20of%20Gilgamesh%20-%20Tablet%20XI.pdf#page=3) | Available | Epic of Gilgamesh, Tablet XI, flood account. Utanapishtim tells Gilgamesh his story. English translation by Maureen Gallery Kovacs, electronic edition by Wolf Carnahan (1998), PDF p. 3. | Identify Utanapishtim as the narrator of the flood episode. |
| [Manu and the Fish](https://www.wisdomlib.org/hinduism/book/satapatha-brahmana-english/d/doc63144.html) | Available | Śatapatha Brāhmaṇa 1.8.1.1–6. Julius Eggeling, trans., Sacred Books of the East, vol. XII, Part I (Oxford, 1882). The fish in this passage of the Vedic ritual text goes unnamed. | Place growth before the move to sea. Correct Part I to 1882. |
| [The Mahājanaka Jātaka](https://vellumandveil.com/buddhism/the-jataka-6/no-539) | Available | Mahājanaka-Jātaka, no. 539, The Jātaka, vol. VI, pp. 22–24. E. B. Cowell and W. H. D. Rouse (1907). This episode ends before the question of who will rule Mithilā is settled. | Keep Maṇimekhalā’s question about effort and the prince’s answer. End in the mango grove. |
| [The Flight from Yomi](https://en.wikisource.org/wiki/Kojiki_%28Chamberlain%2C_1882%29/Section_9) | Available | Kojiki (Records of Ancient Matters), §IX, “The Land of Hades”, translated by Basil Hall Chamberlain (1882). The heading uses Chamberlain’s term for Yomi. | Restore Izanami’s request and the exchange across the boulder. |
| [The Crossing from Tulan](https://www.mesoweb.com/publications/Christenson/PopolVuh.pdf#page=206) | Held | Popol Wuj, K’iche’ Maya sacred history. Allen J. Christenson, Popol Vuh, Mesoweb edition (2007), pp. 195–199 and 206. Compare Luis Enrique Sam Colop’s annotated Spanish translation, PDF p. 150, note 243. | Use a direct translation and preserve uncertainty about the crossing. |
| [The Shipwrecked Servant](https://www.gutenberg.org/cache/epub/15250/pg15250-images.html#d0e3526) | Available | E. T. C. Werner, Myths and Legends of China (1922), ch. VII, “The Shipwrecked Servant” and “A Battle and its Results”, pp. 214–216. Werner names no source for this particular episode. His Lan Ts’ai-ho and Ts’ao Kuo-chiu appear here as Lan Caihe and Cao Guojiu. | Follow the messenger and battle in Werner’s telling. |
| [Daedalus and Icarus](https://www.perseus.tufts.edu/hopper/text?doc=Perseus%3Atext%3A1999.02.0028%3Abook%3D8%3Acard%3D183) | Available | Ovid, Metamorphoses 8.183–235 (Latin line numbers). English translation by Brookes More (1922). Perseus Digital Library. | Keep both hazards and the boy’s delight in flight. |
| [The Voyage of Bran](https://iso.ucc.ie/Immram-brain/Immram-brain-text.html#Section_32) | Available | Immram Brain, edited and translated by Kuno Meyer, The Voyage of Bran Son of Febal, vol. 1 (1895), §§7, 30–34. The woman’s song and the meeting at sea come from different parts of the tale. | Use Meyer’s edition. The surviving Dun Cow fragment starts at §62. |
| [Māui Fishes Up the Land](https://archive.org/details/polynesianmythol00grey/page/39/mode/1up) | Held | One telling published in English by George Grey in Polynesian Mythology (1855), “The Legend of Maui”, pp. 39–45. Māori accounts of the land and the canoe vary by region. | Restore the offering and the movement of the fish. |
| [The Water-Bird](https://vellumandveil.com/african-traditions/yl/xiii-the-water-bird) | Available | M. I. Ogumefu, Yoruba Legends (1929), ch. XIII, “The Water-Bird”, pp. 20–21. This English collection names no individual teller here. Its preface judges stories by a Christian standard. | Keep the water-rat’s advice and the joke about standing on one leg. |
| [Sedna and the Fulmar](https://www.gutenberg.org/files/42084/42084-h/42084-h.htm#social_religion_sedna) | Held | Franz Boas, “Sedna and the Fulmar” (1888), pp. 583–585, first prose account. Boas credits the Oqomiut and Akudnirmiut, in his spelling. This excerpt stops at the return to shore. The song that follows tells a different ending. | Name Sedna and her request. End the episode on land. Remove the suggestion that she chose to let go. |
| [Hræsvelgr](https://en.wikisource.org/wiki/Page:The_Prose_Edda_%281916_translation_by_Arthur_Gilchrist_Brodeur%29.pdf/64) | Available | Snorri Sturluson, Prose Edda, Gylfaginning XVIII, translated by Arthur Gilchrist Brodeur (1916), p. 32. Hárr answers Gangleri in prose and then quotes a verse. | Keep the question about wind and Hárr’s answer. |
| [Prometheus and the Fire](https://beta.perseus.tufts.edu/urn:cts:greekLit:tlg0020.tlg002.perseus-eng2:42/) | Available | Hesiod, Works and Days 47–52. Hugh G. Evelyn-White (1914), Perseus passage beginning at line 42. | Keep the two acts of concealment distinct. Zeus hides fire from people. Prometheus carries it back inside a fennel stalk. |

### What remains open

Invite compensated reviewers familiar with each specific tradition. Share the draft wording, short comparison, source, image labels, prompt and content notice without journal material. Ask whether the passage belongs in a dream journal at all and whether pairing it by image changes its meaning. Record the version, date, feedback, disagreements, requested attribution, scope of permission and product owner decision before changing a hold. No external review or permission has been recorded here.

- **K’iche’ Maya.** Check naming, place names, the relation between the fire and crossing scenes and the use of sacred history in a personal comparison. Consult [Sam Colop’s annotated translation, note 243](https://popol-mayab.org/wp-content/uploads/2018/10/popol-wuj-kaxlan-tzij.pdf#page=150) and [the Newberry manuscript guide](https://www.newberry.org/collection/research-guide/popol-vuh). [Spence describes his secondary sources](https://www.gutenberg.org/cache/epub/56550/pg56550-images.html#pb9).
- **Māori.** Check the regional scope, the offering and the relationship to Te Ika-a-Māui. Distinguish [other tellings and local associations](https://teara.govt.nz/en/whenua-how-the-land-was-shaped/page-2) from Grey’s English version. [Te Rangikāheke’s contribution to Grey’s collections](https://teara.govt.nz/en/biographies/1t66/te-rangikaheke-wiremu-maihi) alone cannot establish the teller of this passage.
- **Inuit.** Ask about regional naming, the choice of episode, family violence and whether to include a comparison. The first prose account appears in Boas, *The Central Eskimo* (1888). Keep [Peter Irniq’s account of Nuliajuk](https://www.historymuseum.ca/wp-content/uploads/2020/06/Nuliajuk-EN.pdf) distinct.
- **Yorùbá.** Check voice, animal names and humour. Discuss the [collection’s preface](https://sacred-texts.com/book/yoruba-legends/preface) alongside [Oyinkan Alade-Belo on oral performance](https://yorubatales.com/about/). Revisit inclusion if feedback calls for a pause.

**Publication record.** The sailor’s [journal page](https://revistas.usp.br/revhistoria/pt_BR/article/view/203376) displays both CC BY-NC 4.0 and CC BY 4.0 language. The [Kovacs translation](https://iucat.iu.edu/catalog/4158489) is a modern edition. These sources are linked, with attribution. Their files are not packaged with Somna. Clarify reuse terms before reproducing translated wording or bundling a source. No permission is inferred from online availability.

**Future additions.** Seven of the 12 available stories currently use Boat. Seek a wider range of landscapes, relationships and experiences for the next collection. Assign new IDs only. For changes to an existing story, preserve its ID and both directions of every comparison.

### Checks on the original 14 stories

- Typecheck and production build passed after each story. All original IDs and 91 possible unordered keys still resolve in both directions. At that point the review holds left 40 distinct reachable pairs, including the fallback choices for the sole available Fire story.
- A separate synthetic journal created on `d5728e3` retained a saved Sedna connection, a Māui draft and a Sedna–Odyssey draft through the browser update. Each remained accessible offline under **My notes**. Reopening the dream and reading showed no held text.
- On `ee700e7`, headless Chrome Canary checked all 11 available readings and 40 possible comparisons offline. Content disclosures opened by keyboard, protected the passages before opening and showed notices again when revisiting. Source details remained independently available. The filter images, comparison images and enlarged layout were checked at 320 CSS pixels and 200% root text size.
- Three previous Sacred Texts destinations returned HTTP 403 to Canary. Their replacement chapters opened in Canary. An isolated run intercepted all 11 public source clicks and confirmed the expected GET destination, with no request body, opener or referrer. The later Android trial covered live destinations.

### Adding a second Fire reading

*Prometheus and the Fire* joins *The Flight from Yomi*. Every filter now offers at least two readings. Compare offers 31 distinct pairs with a shared image. The ten previous fallback choices from Yomi no longer appear in Compare. Existing notes and unfinished pair drafts remain accessible under **My notes**.

- All 14 original entries were unchanged. All 105 unordered pair keys, including the original 91, resolved in both directions.
- In headless Chrome Canary, a synthetic journal upgraded from `6caabb8` reopened a saved Yomi–Gilgamesh note and an unfinished Yomi–Odyssey draft offline. Starting the new Fire comparison in reverse order reopened the same draft. Saving it produced one entry.
- At 320 CSS pixels and 200% root text, the new reading, list and comparison fit without horizontal overflow. The Perseus page opened separately in Canary. An intercepted source click sent only the citation URL in a GET with no body or referrer. The new tab had no opener.

## Conditions before wider use

The [V1 conditions](v1-coverage.md) still apply. V2 also needs the following checks.

1. **Review the library.** Complete the consultations and publication decisions above. Confirm the final wording with the product owners, then recheck both reading lengths, disclosures and saved connections.
2. **Check the installed app on iPhone.** Exercise writing, removing, revisiting, offline reading and source links. Check recovery after backgrounding, closing and reopening the app.
3. **Check native accessibility.** Confirm VoiceOver and TalkBack announce the saved state and skip decorative art. Check titles, contrast and controls at large system text sizes.
