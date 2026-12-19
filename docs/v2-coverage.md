# Somna V2 coverage · 19 December 2026

**Self-reflection and World Mythologies passed the local T15 checks in two Canary profiles. Testing on phones and editorial review of the 14 stories remain open.**

| Area | Verified locally | Still open |
| --- | --- | --- |
| [Notes](../apps/web/src/notes/Notes.ts) | Saving after a conflict, encrypted draft recovery, purge and clear preview | Sync and conflict handling between two physical devices |
| [Self-reflection](../apps/web/src/notes/Reflection.ts) | Personal and Jungian prompts, feelings, handoff to the library | Installed app suspension and restart |
| [World Mythologies](../apps/web/src/myths/Mythologies.ts) | Offline browsing, story and pair notes, source link privacy | Product owners’ review of wording, sources and cultural framing |
| [Logbook](../apps/web/src/pages/LogbookPage.ts) | Conflict links, loading, failure, search and paging | Navigation on a phone |
| [Motif art](../packages/ui/src/MotifArt.ts) | Three themes, narrow layout, enlarged text, virtual screen reader | Native screen readers and phone text scaling |

## T15 verification on 19 December 2026

Two disposable Google Chrome Canary 162 profiles on macOS used one synthetic account on a loopback Bun server. Both upgraded from journal migration 12 to 13. The checks exercised an offline service worker and the browser database. The profiles ran headless. Physical phones, Home Screen installation and native assistive technology still need separate checks.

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

**World Mythologies.** A catalogue kept on the phone, so browsing and reading work offline: 14 curated stories under 6 images (boat, shore, birds, water, flying, fire). A story is retold in the app's own words with its citation, and its link to the passage online opens only when the reader asks, carrying nothing but the address. A story can be read alone or compared with another story that shares an image — and when none does, every other story is offered; either the single story or the pair can carry one personal connection per dream, written under a canonical key, so a comparison begun from either story is the same note. The question comes from the story or the pair and assumes nothing about the dream; nothing here interprets it.

**Logbook marker.** The Logbook lists both sections as entries that open on a saved dream the reader chooses; the address carries only the opaque dream id and the section word, never note content. An entry whose dream holds a note with two versions shows one line saying so, with a link to the section — Self-reflection for a prompt, World Mythologies for a story or a pair — where the choice is made.

**Motif art.** Three wide banners drawn as SVG over the palette's colour variables — the reflection shore, the lens crossing and the library hills — plus a square scene and a line glyph for each of the six images. The stars come out in the darker themes and the birds in Daylight. The drawings carry no text and are hidden from assistive technology, and they are built from SVG presentation attributes only, so nothing depends on inline styles.

**Draft durability.** The [draft writer](../apps/web/src/notes/Drafts.ts) waits for 400 ms of quiet and also tries to flush when the page is hidden. Force-quitting before the write finishes can lose the latest edits. A storage warning means the current draft may exist only in the open editor. Clearing this phone removes drafts, and synced backups cannot restore them.

## Library

The catalogue holds 14 stories under 6 images. The retellings are this app's own words, written from the translations named below; each source link was fetched with a web tool when its entry was written and again by an independent checker; no person has reviewed the entries, and none of it was done in a browser. The wording, the sources and the cultural framing of every entry have not yet been reviewed by the product owners. Two entries name modern works rather than public-domain editions — The Epic of Gilgamesh (Maureen Gallery Kovacs's translation) and The Shipwrecked Sailor (a 2023 Portuguese edition) — and how they are relied on is part of that review.

| Story | People or tradition | Source |
| --- | --- | --- |
| The Shipwrecked Sailor | Ancient Egypt | Papyrus Hermitage 1115, lines 38–44; see also the introduction to Pereira and Rocha da Silva's 2023 Portuguese edition. |
| The Odyssey | Ancient Greece | Homer, Odyssey, Book 13, lines 93–125; English translation by A. T. Murray, Perseus Digital Library. |
| The Epic of Gilgamesh | Ancient Mesopotamia | Tablet XI, flood account; English translation by Maureen Gallery Kovacs. |
| Manu and the Fish | Vedic India, as recorded in the Śatapatha Brāhmaṇa | Kanda I, Adhyāya 8, Brāhmaṇa 1, paragraphs 1–6; English translation by Julius Eggeling, Sacred Books of the East, vol. 12, Part 1 (Oxford, 1885). |
| The Mahājanaka Jātaka | Buddhist (Pāli tradition), India, as recorded in the Jātaka collection | The Jātaka, or Stories of the Buddha's Former Births, vol. VI, ed. E. B. Cowell, translated by E. B. Cowell and W. H. D. Rouse (Cambridge University Press, 1907), No. 539. |
| The Flight from Yomi | Japan, as recorded in the Kojiki (712) | Part II, "The Land of Hades"; English translation by Basil Hall Chamberlain, 1882. |
| The Crossing from Tulan | K'iche' Maya, Guatemala, as recorded in the Popol Vuh | The migration of the ancestors from Tulan (K'iche' text, Part 3 in modern editions); English rendering followed: Lewis Spence, The Popol Vuh (London: David Nutt, 1908). |
| The Shipwrecked Servant | Han Chinese, China, as recorded by E. T. C. Werner | Werner, Myths and Legends of China (London: George G. Harrap & Co., 1922), Chapter VII; the tale is Werner's own retelling, and he names no Chinese source for it. |
| Daedalus and Icarus | Greek myth, as retold by the Roman poet Ovid, Imperial Rome | Ovid, Metamorphoses, Book 8, lines 183–235; Brookes More, Ed. (Boston, 1922), Perseus Digital Library. |
| The Voyage of Bran | Medieval Irish, Ireland, as recorded in the Book of the Dun Cow (c. 1100) | Kuno Meyer (ed. and trans.), The Voyage of Bran Son of Febal to the Land of the Living, vol. 1, Grimm Library no. 4 (London: David Nutt, 1895). |
| Māui Fishes Up the Land | Māori, New Zealand, as recorded by Sir George Grey in Polynesian Mythology (1855) | Grey, Polynesian Mythology and Ancient Traditional History of the New Zealand Race (London: John Murray, 1855), "The Legend of Maui". |
| The Water-Bird | Yoruba, Nigeria, as recorded by M. I. Ogumefu | Ogumefu, Yoruba Legends (London: The Sheldon Press, 1929), chapter XIII, "The Water-Bird". |
| Sedna and the Fulmar | Inuit, Cumberland Sound and Davis Strait, Baffin Island (Nunavut, Canada), as recorded by Franz Boas in 1888 | Boas, "The Central Eskimo", in Sixth Annual Report of the Bureau of Ethnology, Washington, 1888, pp. 583–585. |
| Hræsvelgr | Norse, Iceland, as recorded in the Prose Edda (thirteenth century) | Snorri Sturluson, The Prose Edda, Gylfaginning, section XVIII; English translation by Arthur Gilchrist Brodeur, The American-Scandinavian Foundation, New York, 1916. |

The stories from living oral traditions — Māori, Yoruba, K'iche' Maya and the Inuit accounts — carry recorded, outsider versions of material whose tellers and communities are alive today. They deserve the closest reading in the review.

## Conditions before wider use

The [V1 conditions](v1-coverage.md) still apply. V2 also needs the following checks.

1. **Review the library.** Have the product owners review the wording, the sources and the cultural framing of every story, especially those from living oral traditions named above, and settle how the two modern citations are used. Adding or changing a story's wording never changes its id, so stored notes survive a review.
2. **Try the installed app on iPhone and Android.** Exercise writing, removing, revisiting, offline reading and source links. Check recovery after backgrounding, closing and reopening the app.
3. **Repeat conflicts on separate phones.** Edit the same note offline on each phone, reconnect, follow the marker and settle the conflict. Repeat with one side deleted and verify the outcome on both phones.
4. **Check native accessibility.** Confirm VoiceOver and TalkBack announce the saved state and skip decorative art. Check titles, contrast and controls at large system text sizes.
