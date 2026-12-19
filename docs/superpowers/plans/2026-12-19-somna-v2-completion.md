# Somna V2 completion plan

> **Execution method (yours, already set):** hand out one task per message, `Somna V2 T<n> - <title>`. Each task section below is that brief. No subagents, no tests, no implementer commits.

**Goal:** Take V2 from complete against the mock to complete against the plan: a library worth browsing, the mock's artwork, note conflicts you can find, docs, and a verification pass.

**Architecture:** Notes stay as they are (`apps/web/src/notes/Notes.ts`: trainer collection, `kind: "tags"`, `note:` ids). What changes is the catalogue's shape, one art module in `packages/ui`, the two section components and their mount in `DreamPage.ts`, one Logbook marker, content and docs. No server, storage, service-worker or route changes.

**Tech stack:** Effect 4.2.1 with the Effect UI Html DSL, TypeScript 7, Bun 1.4.4. Check with `bun run check`.

**Spec:** `~/projects/somna/somna-docs/somna-v1-plan.md` lines 11–14; `somna-v1-v2-report.html` from line 815 ("Start with the dreamer", "Readings behind the sample library"); `somna-v2-mockups.html` lines 191–333.

## Decisions taken by default
The scope questions went unanswered, so these are my calls. Flip any on review.
1. Scope: every track below.
2. Library: a thread drafts; you and Odil review before commit (T13).
3. Artwork: port the mock's SVG (T10, T11).
4. Conflicts: flagged on the Logbook row (T12), not in shared sync state.
5. Plan file: `docs/superpowers/plans/2026-12-19-somna-v2-completion.md` here, or beside the V1 plan under `somna/docs/superpowers/plans/`.

## Global constraints
- Open each brief as usual: verify `pwd` and clean status, acknowledge the task id and directory, touch only the named files, ignore other threads' in-progress errors.
- Verify with `bun run check` only. No tests, scratch scripts, stubs, servers, browsers, git writes or subagents. T13 alone may read public sources on the web.
- No casts, no unneeded helpers, no leftover `placeholder` or `void x` lines (grep after each write).
- URLs carry only the opaque dream id and the section word. Notes never enter URLs, logs or links. CSP stays free of `unsafe-inline`: no `style="…"` attributes. SVG presentation attributes are fine.
- `ReflectionTopic`, `WakingFeeling` and story ids are validated when a note is read. Add values only; never rename or remove one.
- Serena is not activated for this checkout (`.serena/` does not exist; activating writes it, which plan mode forbids). First execution step: activate it and add `.serena/` to `.gitignore`. In each task run `lsp.find_referencing_symbols` on every symbol under *References* before changing it, and use `lsp.rename_symbol` for renames.
- Report per task: changed files, one line per *Accept* item, judgement calls, "not checked in a browser".

**Order:** T09, T10 and T12 in parallel → T11 → T13 → T14 → T15.

## Progress
Executed on 2026-12-19 by an orchestrating thread with parallel subagents, at the owner's instruction. The initial implementation tasks were reviewed individually. The record of what is in place and what is still open is `docs/v2-coverage.md`.

- [x] T09 — Catalogue that grows by data
- [x] T10 — Motif art module
- [x] T11 — Mount the art, link the lens to World Mythologies, announce saved tabs. Amended in execution: DreamPage passes the call token as "" until the lens button is used. The text above says `String(model.called)`, which would have opened the section on every dream page.
- [x] T12 — Flag notes with two versions in the Logbook. Added in execution: one scoped CSS rule so the marker reads as a link on a phone, and a recovery in `Notes.ts` for a note that was removed offline on two devices.
- [x] T13 — First real library: 14 stories and 6 images (boat, shore, birds, water, flying, fire). Each source was checked independently. The wording and the sources await the product owners' review.
- [x] T14 — Docs and help
- [x] T15 — Local verification completed on 19 December 2026 after the initial deferral. See [results and remaining phone checks](../../v2-coverage.md). Two Canary profiles and a virtual screen reader were used. Draft recovery required local migration 13, extending the original storage scope.

---

### T09 — Catalogue that grows by data
**Files:** `apps/web/src/myths/Catalogue.ts`, `apps/web/src/myths/Mythologies.ts`. After verified T08.
**References:** `SubjectKey`, `Conns`, `blanks`, `keyed`, `SUBJECTS`, `subjectOf`, `storiesWith`, `connectionTarget`.
**Produces**
- Catalogue: `STORY_IDS = […] as const`, `StoryId = Schema.Literals(STORY_IDS)`, `STORY_ENTRIES = {…} satisfies Record<StoryId, Omit<Story, "id">>`, `STORIES = STORY_IDS.map((id) => ({ id, …STORY_ENTRIES[id] }))`. Same pattern for `MOTIF_IDS`, `Motif` and `MOTIFS`. `subjectOf(key)` parses `story:<id>` or `pair:<a>:<b>` (both ids in the catalogue, `a < b`) instead of looking up a precomputed list. New `storiesSharing(story)`: the other stories with an image in common, in catalogue order. Delete what nothing imports.
- Component: `Conns = Schema.Record(Schema.String, Conn)` (`Record<Key, Value>(key, value)`, `node_modules/effect/dist/Schema.d.ts:3373`; precedent `apps/api/src/recovery/snapshot.ts:11`). `conns` starts `{}`; `connAt(model, key)` returns the draft or `blank()`. `subject`, `writing`, `stale`, `removeOpen` and the message `key` fields become `NoteKey`. Drop `SubjectKey`, `blanks`, `keyed` and the `in Conns.fields` filter; refuse a subject instead when `subjectOf(subjectKey(subject))` is undefined. If a record is refused as a model field, use `Schema.Array(Schema.Struct({ key: Schema.String, conn: Conn }))` and find by key.
- Compare lists `storiesSharing(story.id)`, falling back to every other story when none shares an image.
- The header shows the connection count like Self-reflection: `Optional · 2 connections`.
**Accept**
- Adding a story is one id and one entry. Nothing else in the app changes.
- T05–T07 behaviour is unchanged: reverse reopens the same connection, drafts stay per subject, pair order follows the reader, conflicts settle in this entry.
**Report** the two places an id is written as a known cost.

### T10 — Motif art module (nothing mounted)
**Files:** create `packages/ui/src/MotifArt.ts`; modify `packages/ui/src/index.ts` (one export line) and `apps/web/public/styles.css` (after line 1085). Parallel with T09.
**Consumes:** `Icon` and its `IconNode` shape (`packages/ui/src/Icon.ts`), `LandscapeVariant` (`packages/ui/src/Landscape.ts`).
**Produces**
```ts
export type ExploreBannerKind = "reflection" | "lens" | "library"
/** Wide banner, viewBox "0 0 352 96", aria-hidden, class "motif-art motif-art-<theme>". */
export const ExploreBanner = <M>(h: Html.H<M>, kind: ExploreBannerKind, theme: LandscapeVariant) => …
/** Square scene, viewBox "0 0 100 100", aria-hidden, class "motif-thumb". */
export const MotifThumb = <M>(h: Html.H<M>, motif: string) => …
export const MotifGlyphs: Readonly<Record<string, IconNode>> // "boat", "shore", "birds"
/** Icon(h, MotifGlyphs[motif]), or null for an image without one. */
export const MotifGlyph = <M>(h: Html.H<M>, motif: string) => …
```
- Shapes come from the mock's `motifArt()` (lines 234–247) and icon paths (198–200). Colours only through `--mSun --mStar --mFar --mMid --mNear --mWater --surface --ink --glint`. Stars unless `theme === "daylight"`, birds in daylight, as `Landscape` does. Thumbs for `boat`, `shore` and `birds` as in the mock; any other image gets sun, bank and water only.
- CSS: `.motif-art` (block, full width, `aspect-ratio: 352 / 96`, `border-radius: var(--radius-md)`), `.motif-art-midnight { opacity: .92 }`, `.motif-thumb` (2.6rem square, `.6rem` radius, `flex: none`).
**Accept:** typecheck passes; no inline `style`; the module imports nothing from `apps/`.

### T11 — Mount the art, link the lens to World Mythologies, announce saved tabs
**Files:** `apps/web/src/myths/Mythologies.ts`, `apps/web/src/notes/Reflection.ts`, `apps/web/src/pages/DreamPage.ts`. After T09 and T10.
**Consumes:** T10's exports. Child-to-parent events as in `journal/TagPicker.ts:56,65`; a subscription keyed by a prop refires when the prop changes (`TagPicker.ts:91–93`).
**Produces**
- Both sections take `theme: Theme`. DreamPage passes `h.props.theme` into `reading(h, model, dream, ownerId, section, theme)`.
- Mythologies art: the `library` banner at the top of the browse view and of Compare, and under the place line of a reading. None on Two journeys or My connection, as in the mock. `MotifThumb(h, story.motifs[0])` replaces the two empty spans (lines 313, 405). `MotifGlyph` sits before each filter label.
- Lens link. Reflection declares `export const ReflectionEvents = UiSchema.TaggedEnum({ OpenedMythologies: {} })`, sets `events: ReflectionEvents`, adds message `ClickedMythologies` and a button "Browse World Mythologies" at the end of the lens layer: `ClickedMythologies: ($) => $.emit(ReflectionEvents.OpenedMythologies())`. DreamPage adds `DreamPageMessage.OpenedMythologies`, model `called: Schema.Number` (starts 0), `OpenedMythologies: ($) => $.evolve({ called: (c) => c + 1 })`, and mounts Reflection with `onEmit: { OpenedMythologies: () => DreamPageMessage.OpenedMythologies() }`. Mythologies takes `called: Schema.String`, receives `String(model.called)`, and adds `Subscription.make("called", props.called, () => props.called === "" ? Stream.empty : Stream.make(Message.Called()))`. `Called` opens the entry, returns to the browse view and scrolls into view without moving focus. Mount keys are unchanged, so drafts survive.
- Saved tabs show `"✓ " + prompt.tab` as real text; the `aria-hidden` span (Reflection.ts:441) goes.
- Reflection's banner is `lens` on the lens layer and `reflection` otherwise, above everything inside the open entry.
**Accept**
- `?section=mythology` still opens and scrolls once.
- The lens link opens the sibling the same way. Drafts, filter and pair order survive on both sides. A save never scrolls. Focus never moves.

### T12 — Flag notes with two versions in the Logbook
**Files:** `apps/web/src/notes/Notes.ts`, `apps/web/src/pages/LogbookPage.ts`. Parallel with T09–T11.
**Consumes:** `ListTraining` (`apps/web/src/trainer/Data.ts:15`; its layer is already provided app-wide at `App.ts:158`), `isNoteItem` (Notes.ts:37), `sectionHref` (LogbookPage.ts:77).
**Produces**
```ts
export const NoteReview = Schema.Struct({ dreamId: Schema.String, section: Schema.Literals(["reflection", "mythology"]) })
/** Dreams with a note waiting for a choice, and where it is settled. */
export const noteReviews = (records: ReadonlyArray<TrainingRecord>): ReadonlyArray<NoteReview>
```
- One entry per record whose item or kept-aside item is a note and that has a conflict: the dream from whichever side names it; the section from the key in the readable side's header (`topic:` is reflection, anything else is mythology). Skip a record with no dream or no readable key.
- LogbookPage queries `training: { query: ListTraining, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) }`. Inside `entry(dream)`, when that query succeeded and lists the dream, add `h.p.class("entry-meta")` holding `h.a.class("quiet-link")` to `sectionHref(dream.id, review.section)` with the text "A note on this dream has two versions. Choose which to keep." No new CSS.
- The `SECTIONS` note becomes "Curated stories to browse and compare".
**Accept**
- No marker while loading, failed or filtered out.
- The marker opens the section that settles that note (a topic, or a story or pair).
- Choosing a side removes it. A conflict where one side was cleared still shows.

### T13 — First real library
**Files:** `apps/web/src/myths/Catalogue.ts`, `packages/ui/src/MotifArt.ts` (glyphs and thumbs for new images). After T09 and T10. You and Odil review before commit.
**Rules**
- About a dozen stories in all, from at least six traditions, at least four of them outside the Mediterranean and Near European canon. The three samples keep their ids.
- Retell one passage in our own words (`copy`). Aim for two to four short sentences. Use more when needed to preserve accuracy, a character’s agency, the sequence of events or cultural context.
- Keep the comparison (`short`) to two lines faithful to the same passage. Write an open `prompt` that does not assume the dream contains the image. Name the edition, translator and lines or pages in `ref`. Check the exact HTTPS `url` against a public text of that edition.
- Name a living tradition's people in `place`. No universal meanings. Each image needs at least two stories. Prefer image names that are also built-in tags (`apps/web/src/domain/Tags.ts:40–63`).
**Candidate slate.** The thread verifies every source and may substitute: Popol Vuh, the ancestors cross the sea (K'iche' Maya); Māui and the great fish (Māori; Grey, *Polynesian Mythology*); Hræsvelg's wings (*Gylfaginning*; Brodeur); Izanagi at the door of Yomi (*Kojiki*; Chamberlain); Manu's boat (*Śatapatha Brāhmaṇa*; Eggeling); Mahājanaka at sea (*Jātaka*; Cowell); The Voyage of Bran (Meyer); Daedalus and Icarus (Ovid, Book VIII); one West African story (for example Ogumefu, *Yoruba Legends*), one from a Chinese collection (for example Werner), and one Arctic story from a named published version.
**Optional, not in the mock (drop it if unwanted):** the browse starts on the first image whose name matches one of the dream's tags. That needs a `dreamTags: Schema.Array(Schema.String)` prop passed from DreamPage, with the first image as the default.
**Accept:** typecheck passes. The report lists every story with its source and the lines retold, and flags each story from a living oral tradition.

### T14 — Docs and help
**Files:** `README.md`, `docs/v2-coverage.md` (new), `apps/web/public/help.html`, `apps/web/src/pages/HelpPage.ts`. After T09–T13 behave as intended.
- README: a `## Explore a saved dream` section after *Patterns and practice*, in its bold-lead style (`**Self-reflection**`, `**World Mythologies**`, `**Your notes**`). Limits go inline: all of it is optional; nothing interprets a dream; the catalogue is offline and has N stories; source links open other sites in a new tab and carry no data; notes sync encrypted with the journal, are counted before Clear this phone, and go when the dream is purged; a note with two versions is flagged in the Logbook. Add `apps/web/src/notes` and `apps/web/src/myths` to *Project layout*.
- `docs/v2-coverage.md` in the form of `docs/v1-coverage.md`: dated title, bold summary, a table with "Still open", what worked, conditions before wider use.
- Help: `steps("Exploring a dream", […])` in HelpPage.ts after *Finding patterns and practising*, and the matching `help-section` in help.html. The two views are hand-duplicated.
**Flag, do not change:** the "Somna V1 preview" footers (`HelpPage.ts:95`, `help.html:114`).

### T15 — Verification pass
Yours. A thread only records the outcome in `docs/v2-coverage.md`.
1. `bun run check`. Then `bun run build`, because the repo's `dist/` predates V2.
2. Two Canary profiles on one account. A reflection on each layer, with and without feelings. A connection to a story and to a pair. An offline restart keeps drafts and saved notes.
3. Both profiles offline, the same note edited on both, reconnect. The Logbook row shows the marker, the link opens the right section on the conflict, each choice wins, the marker clears on both. Repeat with one side cleared.
4. Purge a dream: its notes and marker go on the other profile. Clear this phone counts an unsynced note.
5. Art in the three themes, at 320px and at 200% text: banners keep their ratio, thumbs do not squeeze titles, filter chips wrap, no CSP message in the console.
6. Logbook loading, failed and no-match states show no marker. Search and paging still work.
7. Lens → "Browse World Mythologies" opens and scrolls with focus unmoved and drafts intact. A normal dream link opens nothing.
8. Screen reader: "✓" is announced on saved tabs and the art is silent.
9. A source link opens only on tap, in a new tab, with `rel="noopener noreferrer"`.

## Review focus
The five cases most likely to bite, each pinned to a T15 step because no tests are written:
1. Two offline edits to one note overwrite nothing and are findable from the Logbook (step 3).
2. A story later removed from the catalogue hides its stored connection without breaking the entry; a story with no shared image lists every other one (built into T09; check once in a scratch copy).
3. A parent-triggered open remounts nothing, so drafts survive (step 7).
4. Art in Midnight and at 200% text stays decorative and leaves text contrast alone (step 5).
5. A source link leaks nothing and prefetches nothing (steps 5 and 9).
