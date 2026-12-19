# Somna V2 coverage · 19 December 2026

**Both V2 sections — Self-reflection and World Mythologies — are implemented in the checkout and typechecked. Nothing in them has been run in a browser, an installed build or on a phone, and the library's stories await review by the product owners.**

## How to read the estimate

This is an engineering estimate from reading the code as it stands on 19 December 2026. The verification pass was skipped on instruction: nothing described here was exercised in a browser, a built app or on a phone, and no observation of any kind was recorded for V2 in this round. The only mechanical evidence is the typecheck, `bun run check` (`effect-tsgo tsc --noEmit`), which completed with no errors across the checkout while the documentation was still being written.

Every statement below says what the code is written to do, not what was seen to happen. Unlike the V1 note, this one does not score the plan's outcomes: it records where each capability is written and what would have to be exercised before the sections can be trusted with a real journal.

| Area | In place | Still open |
| --- | --- | --- |
| [Notes](../apps/web/src/notes/Notes.ts) | Runtime-validated note model • Encrypted storage beside the dream's linked data • Sync through the existing path • Two-version conflicts settled by the person • Removal with the dream | Behaviour in a running app |
| [Self-reflection and the Jungian lens](../apps/web/src/notes/Reflection.ts) | Six prompts in two layers • Waking feelings • A draft per prompt • Link to World Mythologies | Behaviour in a running app |
| [World Mythologies](../apps/web/src/myths/Mythologies.ts) | Catalogue of 14 stories browsed by 6 images • Reading with its source • Comparison of two stories • One connection per story and per pair | Behaviour in a running app; the library's wording, sources and framing (see Library) |
| [Logbook marker](../apps/web/src/pages/LogbookPage.ts) | Entry point to both sections on a chosen saved dream • Marker on entries with a two-version note, linking to the section that settles it | Behaviour in a running app |
| [Motif art](../packages/ui/src/MotifArt.ts) | Three wide banners • A square scene per image • A line glyph per image • Themes through the palette variables | Checks at 320 px, 200% text and with a screen reader |
| [Docs](../README.md) | A V2 section in the [README](../README.md) • Both help views, in the app ([`HelpPage.ts`](../apps/web/src/pages/HelpPage.ts)) and public ([`help.html`](../apps/web/public/help.html)) | Checking the wording against the app as it runs |

## What is in place

**Notes.** A note about a dream is stored as one item in the journal database's trainer collection, beside the dream's own linked data, under the same encryption and conflict rule as the rest of the journal, so there is no new wire format. Its id is a hash of the dream id and a canonical key: nothing about its content can be read from the id, and the id check refuses a note that has been moved to another dream. When a note is read, the model is validated again — a header that disagrees with the item, a creation time that does not match, or content the note rule refuses marks the item unreadable, and an unreadable note is never shown. When two devices have written two answers to one note, the server keeps one and sets the other aside; only the person chooses which to keep. Removing a dream removes its notes with it.

**Self-reflection and the Jungian lens.** Six prompts in two layers: waking feelings, day residue and associations first, then an optional Jungian lens — shadow, archetypes and ancestry — opened only on request. The waking prompt offers four feelings (Calm, Uneasy, Curious, Awe) to choose alongside words. Every prompt keeps its own draft and its own base stamp, frozen when the draft began, so a save built on a note that has moved on is refused rather than written over, and the person's draft survives. A conflict on a reflection prompt is settled where it was written; a conflict on a story connection is left to World Mythologies. A button hands over to the sibling section, which the dream page opens.

**World Mythologies.** A catalogue kept on the phone, so browsing and reading work offline: 14 curated stories under 6 images (boat, shore, birds, water, flying, fire). A story is retold in the app's own words with its citation, and its link to the passage online opens only when the reader asks, carrying nothing but the address. A story can be read alone or compared with another story that shares an image — and when none does, every other story is offered; either the single story or the pair can carry one personal connection per dream, written under a canonical key, so a comparison begun from either story is the same note. The question comes from the story or the pair and assumes nothing about the dream; nothing here interprets it.

**Logbook marker.** The Logbook lists both sections as entries that open on a saved dream the reader chooses; the address carries only the opaque dream id and the section word, never note content. An entry whose dream holds a note with two versions shows one line saying so, with a link to the section — Self-reflection for a prompt, World Mythologies for a story or a pair — where the choice is made.

**Motif art.** Three wide banners drawn as SVG over the palette's colour variables — the reflection shore, the lens crossing and the library hills — plus a square scene and a line glyph for each of the six images. The stars come out in the darker themes and the birds in Daylight. The drawings carry no text and are hidden from assistive technology, and they are built from SVG presentation attributes only, so nothing depends on inline styles.

**Docs.** A V2 section in the README and the two help views — one in the app and one public — are written as part of this round. Their wording is not repeated here, and nothing in them has been checked against the app as it runs.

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

The [V1 conditions](v1-coverage.md) still apply. For the V2 sections, add:

1. **Review the library.** Have the product owners review the wording, the sources and the cultural framing of every story, especially those from living oral traditions named above, and settle how the two modern citations are used. Adding or changing a story's wording never changes its id, so stored notes survive a review.
2. **Run the sections.** Open Self-reflection and World Mythologies in a browser, an installed build and on a phone, and exercise writing, removing, revisiting, the offline catalogue and the source links.
3. **Check the two-version flow across two devices.** Write one note from two devices, let the conflict appear, settle it in the section where it is marked, and confirm nothing was overwritten and the loser is not silently lost.
4. **Check the art.** Look at the banners, thumbnails and glyphs at 320 px and at 200% text, and with a screen reader.
