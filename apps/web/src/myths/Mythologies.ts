/**
 * World Mythologies on a saved dream: a catalogue that grows by data, browsed
 * by image and read with its source, each story with an optional personal
 * connection, and any two of them compared with a connection of their own.
 * The catalogue works offline. The passage online opens only when the reader
 * asks, and no link carries a dream, an owner or a note.
 *
 * A connection is one note per dream per subject, where a subject is one
 * story or two different stories in either order. It is read and written
 * through notes/Notes.ts like every other note, under the subject's canonical
 * key, so a comparison begun from either story is the same connection. The
 * question comes from the story or the pair but assumes nothing about the
 * dream, and nothing here interprets the dream: only the reader writes what
 * fits. Each subject keeps its own draft and its own base, frozen when the
 * draft began, so nothing is ever written over a connection that changed
 * elsewhere.
 *
 * The browse starts on the first image, in catalogue order, that the dream is
 * tagged with — chosen once, when the entry mounts. Back keeps the chosen
 * image; Return to dream closes the entry, also keeping it. Drafts stay while
 * the entry is open. The other section opens this one through a call token,
 * which DreamPage resets to zero whenever it rebuilds its reading model, so
 * returning to a dream after editing or comparing it never reopens this
 * section with a stale token.
 */
import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { ArrowLeft, Check, ChevronRight, ExternalLink, Pencil, Trash2 } from "lucide"
import { Button, ExploreBanner, Icon, MotifGlyph, MotifThumb, Notice, Sheet, Spinner, TextArea, Theme } from "../../../../packages/ui/src/index.ts"
import { DreamNote, NOTE_LIMITS, NoteKey, prepareNote } from "../../../../packages/domain/src/notes.ts"
import { NoteDraftRow } from "../../../../packages/database/browser/index.ts"
import { JournalTag, paragraphs } from "../domain/Dream.ts"
import { ListDreamNotes } from "../notes/Reflection.ts"
import { forgetDraft, onDraftWrite, readDrafts, rememberDraft } from "../notes/Drafts.ts"
import {
  NoteConflict, NoteWriteResult, removeNote, resolveNote, writeNote, SavedNote, type DreamNotes, type NoteStamp
} from "../notes/Notes.ts"
import {
  BROWSABLE_STORIES, contentNote, isHeld, MOTIFS, MOTIF_IDS, Motif, PAIR_QUESTION, sharedMotifsOf, storiesOf, storiesSharing,
  storiesWith, Story, StoryId, subjectKey, subjectOf, Subject, titleOf
} from "./Catalogue.ts"

// ---- What is read, and what is kept on screen -------------------------------------------------

type Notes = AsyncResult.AsyncResult<DreamNotes, unknown>
type At = {
  readonly model: Model
  readonly queries: { readonly notes: Notes }
  readonly props: { readonly ownerId: string; readonly dreamId: string }
}

/**
 * A note as it was read: the revision and time a later write is built on. Null
 * when no note existed. `chosen` is the side the person picked in a conflict,
 * set only when a draft was re-based on that choice.
 */
const Stamp = Schema.NullOr(Schema.Struct({
  version: Schema.Number,
  updatedAt: Schema.Number,
  chosen: Schema.optionalKey(DreamNote)
}))
type Stamp = typeof Stamp.Type
const stampArg = (base: Stamp): NoteStamp => base === null ? undefined : base

/** One subject's unsaved words. The base is frozen when the draft began and never read again at submit. */
const Conn = Schema.Struct({ touched: Schema.Boolean, text: Schema.String, base: Stamp })
const blank = (): typeof Conn.Type => ({ touched: false, text: "", base: null })

/** One draft per subject, kept under its key, so a draft stays while another story or pair is opened. */
const Conns = Schema.Record(Schema.String, Conn)

/** A subject's draft: blank until its first change, so a subject never read is never kept. */
const connAt = (model: Model, key: string) => model.conns[key] ?? blank()

/** The last thing the person was told about a write. */
const Word = UiSchema.TaggedEnum({ None: {}, Saved: {}, Removed: {}, Resolved: {}, Failed: {}, Stale: {}, Invalid: {} })

const Model = Schema.Struct({
  open: Schema.Boolean,
  filter: Motif,
  /** What is being read or connected to: one story's key, or a pair's. */
  subject: Schema.NullOr(NoteKey),
  /** For a comparison, the story it began from. It is shown first; the stored key does not depend on it. */
  first: Schema.NullOr(StoryId),
  /** A story; choosing what to compare it with; the two readings; or the connection to what is open. */
  page: Schema.Literals(["reading", "compare", "pair", "connection"]),
  conns: Conns,
  /** Connections already saved, removed or dropped in this visit: a restore never comes back over them. */
  spent: Schema.Record(Schema.String, Schema.Boolean),
  busy: Schema.Boolean,
  writing: Schema.NullOr(NoteKey),
  /** The subject whose save was refused because its connection had moved on. */
  stale: Schema.NullOr(NoteKey),
  removeOpen: Schema.NullOr(NoteKey),
  /** The connection the pending removal is built on: frozen when the question was asked. */
  removing: Stamp,
  word: Word,
  /** Whether the last draft write or clear reached this phone. */
  draftKept: Schema.Boolean,
  attempt: Schema.Number
})
type Model = typeof Model.Type

const Message = UiSchema.TaggedEnum({
  Toggled: {},
  /** The entry opened on arrival: it is brought into view, once, without taking focus. */
  Arrived: {},
  /** The other section asked for this one: open it and bring it into view. */
  Called: {},
  /** Drafts this phone kept from an earlier visit, once the notes could be read. */
  Restored: { drafts: Schema.Array(NoteDraftRow) },
  PickedMotif: { motif: Motif },
  OpenedStory: { story: StoryId },
  /** From My notes straight into that connection's editor, for a story or a pair. */
  OpenedConnection: { key: NoteKey },
  BackToExamples: {},
  ReturnedToDream: {},
  /** From a reading to the story's question. */
  ClickedConnect: {},
  /** From the connection back to what it was opened from. The draft stays. */
  ClickedBack: {},
  ClickedCompare: {},
  /** The second story. The pair is the same whichever story the comparison began from. */
  ChoseOther: { story: StoryId },
  /** From the two readings back to choosing, or from choosing back to the reading. */
  ClickedBackFromCompare: {},
  ChangedComparison: {},
  UpdatedText: { key: NoteKey, text: Schema.String },
  ClickedClear: { key: NoteKey },
  RequestedSave: {},
  ClickedRemove: {},
  CancelledRemove: {},
  ConfirmedRemove: {},
  /** Null when the write itself failed. */
  Wrote: { outcome: Schema.NullOr(NoteWriteResult) },
  ClickedKeepCurrent: { key: Schema.String },
  ClickedKeepOther: { key: Schema.String },
  /** `stamp` is the side as it was shown; null when the choice clears the note. */
  Resolved: { ok: Schema.Boolean, key: Schema.String, stamp: Stamp },
  ClickedUseSaved: {},
  /** Re-bases the refused draft on the connection as it is shown now, keeping the words. */
  ClickedKeepDraft: {},
  ClickedRetryLoad: {},
  ClickedDismiss: {},
  /** Whether the last draft write or clear reached this phone. */
  DraftKept: { wrote: Schema.Boolean }
})
type Message = typeof Message.Type

type H = Html.H<Message>

const panel = Html.ref("Mythologies", "section")

/**
 * The image the browse starts on: the first one, in catalogue order, whose
 * label is one of the dream's tags. A label is matched whole, after trimming,
 * case-insensitively.
 */
const startFilter = (tags: ReadonlyArray<string>): Motif =>
  MOTIFS.find((motif) => tags.some((tag) => tag.trim().toLowerCase() === motif.label.toLowerCase()))?.id ?? MOTIF_IDS[0]

const init = (): Model => ({
  open: false,
  filter: "boat",
  subject: null,
  first: null,
  page: "reading",
  conns: {},
  spent: {},
  busy: false,
  writing: null,
  stale: null,
  removeOpen: null,
  removing: null,
  word: Word.None(),
  draftKept: true,
  attempt: 0
})

const loaded = (notes: Notes): DreamNotes | null => AsyncResult.isSuccess(notes) ? notes.value : null

/** The canonical key of a story's connection. Every story in the catalogue has one. */
const keyOfStory = (story: StoryId): NoteKey => subjectKey({ kind: "story", story })
/** The subject a key stands for. Every key the model holds is one of the catalogue's. */
const subjectAt = (key: NoteKey | null): Subject | undefined => key === null ? undefined : subjectOf(key)
const isPair = (key: NoteKey | null): boolean => subjectAt(key)?.kind === "pair"

/**
 * A subject that involves a story held for review. Its reading is not shown,
 * so its connection is reached from My notes and leads back to the examples.
 */
const heldSubject = (subject: Subject | undefined): boolean =>
  subject !== undefined && storiesOf(subject).some((story) => isHeld(story.id))
const heldKey = (key: NoteKey | null): boolean => heldSubject(subjectAt(key))

/** What is said about stories held for review: the story is away from the browse, the person's words are not. */
const HELD_NOTE = "These stories are under review. You can still edit, save or remove your connections."

/** A subject's own notes only. Other connections, reflections and conflicts are not its to show or settle. */
const savedIn = (value: DreamNotes | null, key: string | null): SavedNote | undefined =>
  value?.notes.find((note) => note.key === key)
const conflictIn = (value: DreamNotes | null, key: NoteKey): NoteConflict | undefined =>
  value?.conflicts.find((conflict) => conflict.key === key)
const stampOf = (saved: SavedNote | undefined): Stamp =>
  saved === undefined ? null : { version: saved.version, updatedAt: saved.updatedAt }

/** A stamp as it was stored, read by this entry's own rule; anything else comes back as no connection. */
const storedStamp = (base: Record<string, unknown> | null): Stamp =>
  Schema.is(Stamp)(base) ? base : null

/**
 * The two readings in the order the person is reading them: the one the
 * comparison began from stays first. Only the stored key and the draft are
 * canonical; what is shown follows the reader.
 */
const readingsOf = (model: Model, key: NoteKey): ReadonlyArray<Story> => {
  const stories = storiesOf(subjectAt(key)!)
  const lead = model.first === null ? undefined : stories.find((story) => story.id === model.first)
  return lead === undefined ? stories : [lead, ...stories.filter((story) => story !== lead)]
}

/** What the editor shows: the person's unsaved words, or else the connection as saved. */
const shown = (model: Model, key: NoteKey, value: DreamNotes | null): string =>
  connAt(model, key).touched ? connAt(model, key).text : savedIn(value, key)?.text ?? ""

const tooLong = (text: string): boolean => text.trim().length > NOTE_LIMITS.textMaxLength

// ---- Query and commands -----------------------------------------------------------------------

const stampAt = ($: At, key: NoteKey): Stamp => stampOf(savedIn(loaded($.queries.notes), key))

/** Reads the clock in an effect, then writes. A write that throws answers null. */
const attempt = <A>(write: (now: number) => Promise<A>) =>
  Effect.flatMap(Effect.sync(() => Date.now()), (now) =>
    Effect.match(Effect.tryPromise(() => write(now)), {
      onSuccess: (outcome: A) => outcome,
      onFailure: () => null
    }))

/** The subject of a write, as the catalogue holds it. A key outside the catalogue is refused before anything runs. */
const SubjectArg = Subject.check(Schema.makeFilter((subject) => subjectOf(subjectKey(subject)) !== undefined))

export class WriteConnection extends Command.Service<WriteConnection>()("somna/myths/notes/Write", {
  args: { ownerId: Schema.String, dreamId: Schema.String, subject: SubjectArg, text: Schema.String, base: Stamp },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId, subject, text, base }) =>
    Effect.map(
      attempt((now) => writeNote(ownerId, dreamId, { target: subject, text, feelings: [] }, stampArg(base), now)),
      (outcome) => Message.Wrote({ outcome }))))
}

export class RemoveConnection extends Command.Service<RemoveConnection>()("somna/myths/notes/Remove", {
  args: { ownerId: Schema.String, dreamId: Schema.String, subject: SubjectArg, base: Stamp },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId, subject, base }) =>
    Effect.map(
      attempt((now) => removeNote(ownerId, dreamId, subjectKey(subject), stampArg(base), now)),
      (outcome) => Message.Wrote({ outcome }))))
}

/** The stamp of the side the person kept, exactly as it was shown, marked as chosen. Null when the choice clears the note. */
const chosenStamp = (conflict: NoteConflict, side: "current" | "proposed"): Stamp => {
  const note = side === "current" ? conflict.current : conflict.proposed
  return note === null ? null : { version: conflict.version, updatedAt: note.updatedAt, chosen: note }
}

/** Settles a conflict with the side as displayed: the connection the server keeps, or the one it kept aside. */
export class ResolveConnection extends Command.Service<ResolveConnection>()("somna/myths/notes/Resolve", {
  args: { ownerId: Schema.String, conflict: NoteConflict, side: Schema.Literals(["current", "proposed"]) },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, conflict, side }) =>
    Effect.map(
      Effect.match(Effect.tryPromise(() => resolveNote(ownerId, conflict, side)), {
        onSuccess: (ok: boolean) => ok,
        onFailure: () => false
      }),
      (ok) => Message.Resolved({ ok, key: conflict.key, stamp: chosenStamp(conflict, side) }))))
}

/**
 * The person's words for a subject. The first change, whether typed or
 * cleared, freezes the base: a connection that was absent then stays absent
 * for that draft, and one at revision 3 stays at 3.
 */
const redraft = ($: At, key: NoteKey, text: string): Model => {
  const { model } = $
  if (model.busy || model.subject !== key || model.page !== "connection" || loaded($.queries.notes) === null) return model
  const conn = connAt(model, key)
  const next = { ...model, conns: { ...model.conns, [key]: { touched: true, text, base: conn.touched ? conn.base : stampAt($, key) } } }
  rememberDraft($.props.ownerId, $.props.dreamId, key, { text, feelings: [] }, next.conns[key].base)
  return next
}

// ---- Views ------------------------------------------------------------------------------------

const wordsOf = (side: DreamNote | null): string => side === null ? "Cleared" : side.text || "No words"

/** One conflict with both sides named. A cleared side is said to be cleared, never shown as empty words. */
const conflictView = (h: H, title: string, conflict: NoteConflict, locked: boolean) =>
  h.div.class("tr-entry").attr("role", "group").attr("aria-label", "Two versions of a note").children(
    h.p.children(`Two versions of your connection to “${title}” exist. Choose which one to keep.`),
    h.p.class("tr-copy").children(h.strong.children("Current"), h.span.children(wordsOf(conflict.current))),
    h.p.class("tr-copy").children(h.strong.children("Other version"), h.span.children(wordsOf(conflict.proposed))),
    conflict.unreadable
      ? h.p.class("tr-note").children("One version can't be read on this phone, so neither can be chosen here.")
      : h.div.class("tr-actions").children(
        Button(h, { variant: "tonal", size: "sm", disabled: locked, onPress: Message.ClickedKeepCurrent({ key: conflict.key }) })
          .children("Keep current"),
        Button(h, { variant: "tonal", size: "sm", disabled: locked, onPress: Message.ClickedKeepOther({ key: conflict.key }) })
          .children("Keep other version")
      )
  )

const dismiss = (h: H) => Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedDismiss() }).children("Dismiss")

/** The subject a refused save was for, when it is still known. */
const refused = (model: Model): NoteKey | null => model.writing ?? model.stale

/** What the person was last told about a write. Shown wherever they are in the entry. */
const notices = (h: H, model: Model) => {
  const locked = model.busy
  const word = model.word._tag
  const key = refused(model)
  return [
    locked && Notice(h, { tone: "info", children: [Spinner(h), "Saving on this device…"] }),
    word === "Saved" && Notice(h, { tone: "success", children: ["Saved on this device.", dismiss(h)] }),
    word === "Removed" && Notice(h, { tone: "success", children: ["Connection removed. The dream stays as it is.", dismiss(h)] }),
    word === "Resolved" && Notice(h, { tone: "success", children: ["That version is kept.", dismiss(h)] }),
    word === "Failed" && Notice(h, { tone: "error", alert: true, children: [
      "Couldn't save. Your words are still here. Try again.", dismiss(h)
    ] }),
    // Nothing was written over. A draft stays until the person decides what to do with it:
    // kept on the connection as shown now, or dropped for the saved one.
    word === "Stale" && Notice(h, { tone: "offline", children: [
      "This connection changed on another device. Nothing was written over, and any draft of yours is still here.",
      Button(h, { size: "sm", variant: "quiet", disabled: locked, onPress: Message.ClickedKeepDraft() }).children("Keep my draft"),
      Button(h, { size: "sm", variant: "quiet", disabled: locked, onPress: Message.ClickedUseSaved() }).children("Use the saved connection")
    ] }),
    word === "Invalid" && Notice(h, { tone: "error", alert: true, children: [
      key !== null && tooLong(connAt(model, key).text)
        ? `Use up to ${NOTE_LIMITS.textMaxLength} characters.`
        : "Write something to keep a connection.",
      dismiss(h)
    ] }),
    // The draft reaches this phone a moment later; when that fails, it is said, but nothing stops.
    !model.draftKept && Notice(h, { tone: "offline", children: [
      "A draft couldn't be written to storage just now. It stays in this app, and saving and removing still work.",
      dismiss(h)
    ] })
  ]
}

/** The stories under one image. */
const examples = (h: H, motif: Motif, value: DreamNotes | null, locked: boolean) => {
  const found = storiesWith(motif)
  const label = MOTIFS.find((entry) => entry.id === motif)!.label
  return h.section.class("tr-entry").attr("aria-label", "Curated examples").children(
    h.p.class("tr-note").children(`${label} · ${found.length} ${found.length === 1 ? "story" : "stories"}`),
    h.h3.children("Curated examples"),
    found.map((story) => h.button.attrs({ type: "button" }).class("tr-lesson")
      .on("click", Message.OpenedStory({ story: story.id })).children(
        // The image being browsed, which is not always the story's first one.
        MotifThumb(h, motif),
        // Wraps on a narrow screen; the place and line stay under the title.
        h.span.class("tr-copy").children(
          h.small.children(story.place),
          h.strong.children(story.title),
          h.small.children(savedIn(value, keyOfStory(story.id)) === undefined ? story.sub : `${story.sub} · has your connection`)
        ),
        h.span.attr("aria-hidden", "true").children("›")
      ))
  )
}

/**
 * Saved connections, each reopening its own editor. Personal reflections are listed where they are written.
 * Include drafts for held stories and pairs. A new story can replace a fallback list in Compare,
 * leaving My notes as the only way to reopen a previous pair.
 */
const myNotes = (h: H, model: Model, value: DreamNotes, locked: boolean) => {
  const excerpt = (text: string): string => text.length > 80 ? text.slice(0, 80) + "…" : text
  const own = value.notes.flatMap((note) => {
    const subject = subjectOf(note.key)
    return subject === undefined
      ? []
      : [{ note, key: note.key, title: titleOf(subject), text: note.text, held: heldSubject(subject), draft: false }]
  })
  // Only where no connection is saved: that connection is listed once, as saved.
  const drafted = Object.entries(model.conns).flatMap(([key, conn]) => {
    const subject = subjectOf(key)
    return subject === undefined || (subject.kind !== "pair" && !heldSubject(subject)) || !conn.touched ||
        conn.text.trim() === "" || savedIn(value, key) !== undefined
      ? []
      : [{ key, title: titleOf(subject), text: conn.text, held: heldSubject(subject), draft: true }]
  })
  const items = [...own, ...drafted]
  // Nothing at all for a dream with only personal reflections.
  if (items.length === 0) return null
  return h.section.class("tr-entry").attr("aria-label", "My notes").children(
    h.h3.children("My notes"),
    h.div.class("tr-actions").children(...items.map(({ key, title, text, held, draft }) => Button(h, {
      variant: "quiet", size: "sm", disabled: locked, onPress: Message.OpenedConnection({ key })
    }).children(`${title}${held ? (draft ? " (draft, under review)" : " (under review)") : draft ? " (draft)" : ""}: ${excerpt(text)}`))),
    // Said once for every held item above.
    items.some((item) => item.held) && h.p.class("tr-note").children(HELD_NOTE),
    own.some(({ note }) => note.pending) && h.small.children("Waiting to sync")
  )
}

/**
 * One story's place, retelling and source, on its own. `words` is the
 * retelling as shown here: the whole one when the story is read alone, the
 * short one when it stands beside another.
 */
const passage = (h: H, story: Story, words: string) => {
  const note = contentNote(story.id)
  // Use the citation’s own page number. A scan on an HTML page such as .pdf/64 is a normal web link.
  const pdfPage = /\.pdf#page=(\d+)$/i.exec(story.url)?.[1]
  return h.div.class("tr-entry").children(
    h.p.class("tr-note").children(story.place),
    h.h4.children(story.title),
    // A story with a content note keeps its retelling behind a closed disclosure until the
    // reader opens it. Keyed by story, so an open one never carries over to another story.
    note === undefined
      ? h.p.children(words)
      : h.details.key(story.id).children(
        h.summary.children(`Content note · ${note}. Show or hide the retelling.`),
        h.p.children(words)
      ),
    // Its own source, kept apart from the retelling: where it came from is one thing, what it says is another.
    h.details.children(
      h.summary.children(`Source & context · ${story.title}`),
      h.p.class("tr-note").children(story.ref),
      h.p.class("tr-note").children("This is one telling. Other versions may differ."),
      pdfPage !== undefined && h.p.class("tr-note").children(
        `If the file downloads, open it from Downloads. In your PDF viewer, go to page ${pdfPage}.`
      ),
      h.a.attrs({ href: story.url, target: "_blank", rel: "noopener noreferrer" })
        .children(Icon(h, ExternalLink), `${story.sourceLabel} · ${story.title} (${pdfPage === undefined ? "opens in a new tab" : "may download"})`)
    )
  )
}

const titleOfKey = (key: string | null): string => {
  const subject = key === null ? undefined : subjectOf(key)
  return subject === undefined ? "this story" : titleOf(subject)
}

/** A subject's name in the order its readings are shown, so the heading never swaps them. */
const titleIn = (model: Model, key: NoteKey | null): string =>
  key === null ? titleOfKey(key) : readingsOf(model, key).map((story) => story.title).join(" × ")

/** One story as a short reading, with its source on request. */
const reading = (h: H, key: NoteKey, value: DreamNotes | null, locked: boolean, writable: boolean, theme: Theme) => {
  const story = storiesOf(subjectAt(key)!)[0]
  if (story === undefined) return [h.p.class("tr-note").children("That story isn't in this catalogue.")]
  const saved = savedIn(value, key)
  return [
    // The place is said once, with the reading below it.
    h.p.class("tr-note").children("Short reading"),
    ExploreBanner(h, "library", theme),
    passage(h, story, story.copy),
    h.div.class("tr-actions").children(
      // The story asks one question about the dream. Nothing is answered for the person.
      Button(h, { variant: "primary", size: "sm", disabled: locked || !writable, onPress: Message.ClickedConnect() })
        .children(Icon(h, Pencil), saved === undefined ? "Reflect on this story" : "Your connection"),
      Button(h, { variant: "tonal", size: "sm", onPress: Message.ClickedCompare() }).children("Compare with another story")
    ),
    h.div.class("tr-actions").children(
      Button(h, { variant: "tonal", size: "sm", onPress: Message.BackToExamples() }).children(Icon(h, ArrowLeft), "Back to examples"),
      Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
    )
  ]
}

/** The other stories to compare with. Never the story itself. */
const compare = (h: H, key: NoteKey, value: DreamNotes | null, locked: boolean, theme: Theme) => {
  const story = storiesOf(subjectAt(key)!)[0]
  if (story === undefined) return [h.p.class("tr-note").children("That story isn't in this catalogue.")]
  // The browsable stories it shares an image with, or every other browsable story when it shares none.
  const sharing = storiesSharing(story)
  const others = sharing.length > 0 ? sharing : BROWSABLE_STORIES.filter((other) => other.id !== story.id)
  return [
    h.section.class("tr-entry").attr("aria-label", "Compare stories").children(
      ExploreBanner(h, "library", theme),
      h.h3.children("Compare stories"),
      h.p.children(sharing.length > 0
        ? `Read ${story.title} alongside another story that shares one of its images.`
        : `Read ${story.title} alongside another story.`),
      others.map((other) => h.button.attrs({ type: "button" }).class("tr-lesson")
        .on("click", Message.ChoseOther({ story: other.id })).children(
          // An image the two share, when they share one; else the story's own, which claims no match.
          MotifThumb(h, other.motifs.find((image) => story.motifs.includes(image)) ?? other.motifs[0]),
          h.span.class("tr-copy").children(h.small.children(other.place), h.strong.children(other.title)),
          h.span.attr("aria-hidden", "true").children("›")
        ))
    ),
    h.div.class("tr-actions").children(
      Button(h, { variant: "tonal", size: "sm", disabled: locked, onPress: Message.ClickedBackFromCompare() })
        .children(Icon(h, ArrowLeft), "Back to the reading"),
      Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
    )
  ]
}

/** Two readings side by side: each in its own place with its own source. What they share is left to the reader. */
const pair = (h: H, model: Model, key: NoteKey, value: DreamNotes | null, locked: boolean, writable: boolean) => {
  const subject = subjectAt(key)
  if (subject === undefined || subject.kind !== "pair") return [h.p.class("tr-note").children("That comparison isn't in this catalogue.")]
  const stories = storiesOf(subject)
  const shared = sharedMotifsOf(subject).map((id) => MOTIFS.find((motif) => motif.id === id)!.label).join(" · ")
  const saved = savedIn(value, key)
  return [
    h.section.class("tr-entry").attr("aria-label", "Two stories").children(
      // Said only when the two do share an image: a comparison made without one has no empty label.
      shared !== "" && h.p.class("tr-note").children(`Shared image · ${shared}`),
      h.h3.children("Two stories"),
      h.p.class("tr-note").children(
        "These images help you browse. Each story has its own context. You decide whether the stories have anything in common."
      ),
      // Beside another story each passage is shown in its short form.
      readingsOf(model, key).map((story) => passage(h, story, story.short))
    ),
    h.div.class("tr-actions").children(
      Button(h, { variant: "primary", size: "sm", disabled: locked || !writable, onPress: Message.ClickedConnect() })
        .children(Icon(h, Pencil), saved === undefined ? "Connect to my dream" : "Your connection"),
      Button(h, { variant: "tonal", size: "sm", disabled: locked, onPress: Message.ChangedComparison() }).children("Change comparison")
    ),
    h.div.class("tr-actions").children(
      Button(h, { variant: "tonal", size: "sm", onPress: Message.BackToExamples() }).children(Icon(h, ArrowLeft), "Back to examples"),
      Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
    )
  ]
}

/**
 * Every word of the dream this phone holds, for rereading beside the story.
 * Nothing is split off as a title: a one-line dream is shown as it is.
 * Only ever shown, never sent anywhere.
 */
const dreamParts = (text: string): ReadonlyArray<string> => text.trim() === "" ? [] : paragraphs(text)

/** My connection to what is open: its question, the dream and the reading or readings to revisit, and the person's own words. */
const connection = (h: H, model: Model, key: NoteKey, value: DreamNotes | null, dreamText: string) => {
  const subject = subjectAt(key)
  if (subject === undefined) return [h.p.class("tr-note").children("That story isn't in this catalogue.")]
  const conn = connAt(model, key)
  const saved = savedIn(value, key)
  const conflict = conflictIn(value, key)
  const text = shown(model, key, value)
  const locked = model.busy
  const valid = prepareNote({ target: subject, text, feelings: [] }) !== null
  const parts = dreamParts(dreamText)
  const stories = readingsOf(model, key)
  const pairReadings = subject.kind === "pair"
  // A story held for review keeps its wording back: not its retelling, and not its question.
  const held = stories.filter((story) => isHeld(story.id))
  // Each kind of content among the retellings shown here, said once, before any of them opens.
  const notes = [...new Set(stories.flatMap((story) => isHeld(story.id) ? [] : contentNote(story.id) ?? []))]
  const lead = stories[0]
  // With a story held, the pair's question would ask about wording that is not shown, so the
  // label only names the connection the person already has.
  const question = held.length > 0
    ? pairReadings ? "Your connection to these two stories" : `Your connection to “${lead?.title ?? ""}”`
    : pairReadings ? PAIR_QUESTION : lead === undefined ? "" : lead.prompt
  return [
    h.section.class("tr-entry").attr("aria-label", "My connection").children(
      h.p.class("tr-note").children(titleIn(model, key)),
      h.h3.children("My connection"),
      // Always here, also when a conflict has taken the editor's place. A held story's
      // reading is not shown, so its connection leads back to the examples.
      h.div.class("tr-actions").children(
        Button(h, {
          variant: "ghost", size: "sm", disabled: locked, onPress: held.length > 0 ? Message.BackToExamples() : Message.ClickedBack()
        }).children(Icon(h, ArrowLeft), held.length > 0 ? "Back to examples"
          : pairReadings ? "Back to the two readings" : "Back to the reading")
      ),
      // Said here, where the retelling would be: what is withheld and what is not.
      held.length > 0 && Notice(h, { tone: "info", children: [HELD_NOTE] }),
      h.details.children(
        h.summary.children(`Revisit the dream and reading${notes.length > 0 ? ` · ${notes.join(" · ")}` : ""}`),
        parts.length === 0
          ? h.p.class("tr-note").children("This dream has no written text on this phone.")
          : h.blockquote.children(parts.map((part) => h.p.children(part))),
        stories.map((story) => isHeld(story.id)
          ? h.p.class("tr-note").children(`“${story.title}” is under review, so its retelling is not shown here.`)
          : h.p.class("tr-note").children(`${story.title} · ${story.copy}`))
      ),
      // Nothing is written until the notes are open. A held connection has no reading to fall back
      // to, so until then the person's own words are shown, not edited.
      value === null && h.div.class("tr-stack").children(
        conn.touched && conn.text.trim() !== "" && h.blockquote.children(h.p.children(conn.text)),
        h.p.class("tr-note").attr("role", "status").children("This connection can be edited once your notes are open.")
      ),
      // The question is the only prompt. It assumes nothing about the dream, and nothing interprets it.
      conflict === undefined && value !== null && h.form.class("tr-stack").on("submit", Message.RequestedSave()).children(
        TextArea(h, {
          key: "connection:" + key,
          label: question,
          value: text,
          error: tooLong(text) ? `Shorten your text to ${NOTE_LIMITS.textMaxLength} characters to save.` : null,
          rows: 3,
          description: `${text.trim().length} / ${NOTE_LIMITS.textMaxLength} characters`,
          placeholder: "Write in your own words…",
          disabled: locked,
          onUpdate: (words) => Message.UpdatedText({ key, text: words })
        }),
        h.p.class("tr-note").children("Nothing here interprets your dream. Write only what fits for you."),
        h.div.class("tr-actions").children(
          text !== "" && Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedClear({ key }) })
            .children("Clear text"),
          saved === undefined
            ? Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedBack() }).children("Skip for now")
            : Button(h, { variant: "quiet", size: "sm", disabled: locked, onPress: Message.ClickedRemove() })
              .children(Icon(h, Trash2), "Remove connection")
        ),
        saved?.pending === true && h.small.children("Waiting to sync"),
        h.div.class("tr-actions").children(
          Button(h, { type: "submit", variant: "primary", disabled: locked || !conn.touched || !valid, focusableWhenDisabled: true })
            .children(Icon(h, Check), saved === undefined ? "Add connection to dream" : "Update connection")
        )
      )
    ),
    // A connection in conflict asks for a choice first. Unsaved words wait until it is made.
    conflict !== undefined && h.section.class("tr-stack").children(
      conflictView(h, titleIn(model, key), conflict, locked),
      conn.touched && h.p.class("tr-note").children("Your draft is still here. Save it once you've chosen.")
    )
  ]
}

// ---- Component --------------------------------------------------------------------------------

export const Mythologies = Html.component({
  name: "DreamMythologies",
  props: Schema.Struct({
    ownerId: Schema.String, dreamId: Schema.String, dreamText: Schema.String, dreamTags: Schema.Array(Schema.String),
    openAt: Schema.Boolean, theme: Theme, called: Schema.String
  }),
  model: Model,
  message: Message,
  restore: false,
  queries: {
    notes: { query: ListDreamNotes, args: ({ props, model }) => ({ ownerId: props.ownerId, dreamId: props.dreamId, attempt: model.attempt }) }
  }
}).make({
  // Open on arrival only when the Logbook asked for this section. The filter
  // is chosen once, at mount: later tag changes do not move it.
  init: ($) => ({ ...init(), open: $.props.openAt, filter: startFilter($.props.dreamTags) }),
  // Only when the Logbook asked for this section. A normal link, and every later save, leaves the view where it is.
  // Stored drafts come back once the notes could be read, since restoring builds on them.
  subscriptions: ({ props, queries }) => [
    props.openAt && Subscription.make("arrive", Stream.make(Message.Arrived())),
    // The other section asked for this one. The key is the prop, so a new value
    // restarts the subscription and it emits once; on mount with "" it emits nothing.
    Subscription.make("called", props.called, () => props.called === "" ? Stream.empty : Stream.make(Message.Called())),
    Subscription.make("drafts", AsyncResult.isSuccess(queries.notes) ? props.ownerId : "", () =>
      AsyncResult.isSuccess(queries.notes)
        ? Stream.map(
          Stream.fromEffect(Effect.promise(() => readDrafts(props.ownerId, props.dreamId))),
          (stored) => Message.Restored({ drafts: stored }),
        )
        : Stream.empty),
    // A draft write or clear that failed is told here, in this entry's words.
    Subscription.make("draft-write", "", () =>
      Stream.callback<typeof Message.Type>(Effect.fnUntraced(function*(queue) {
        yield* Effect.acquireRelease(
          Effect.sync(() => onDraftWrite((wrote) => Queue.offerUnsafe(queue, Message.DraftKept({ wrote })))),
          (stop) => Effect.sync(stop),
        )
        yield* Effect.never
      }))),
  ],
  update: {
    Toggled: ($) => ({ ...$.model, open: !$.model.open, subject: null, first: null, page: "reading", removeOpen: null, removing: null }),
    Arrived: ($) => $.set($.model).run(HtmlCommand.scrollIntoView(panel, () => Component.noop, { block: "start" })),
    // Stored drafts come back under their own key, whichever story the
    // comparison began from, and only where nothing has happened yet: what the
    // person typed, saved, removed or dropped in this visit stays as it is.
    // A stale base is restored as it stands, on a connection waiting to be
    // sent too: saving such a draft is then refused as stale, and nothing is
    // written over.
    Restored: ($, { drafts: stored }) => {
      let model = $.model
      for (const draft of stored) {
        if (subjectOf(draft.key) === undefined || connAt(model, draft.key).touched || model.spent[draft.key]) continue
        model = { ...model, conns: { ...model.conns, [draft.key]: { touched: true, text: draft.text, base: storedStamp(draft.base) } } }
      }
      return model
    },
    // The other section asked for this one: back to the browse view with the entry open. Every draft and the chosen image stay.
    // An open connection editor stays exactly as it is, mounted with its words: the call only brings the entry into view.
    Called: ($) => {
      const { model } = $
      if (model.busy) return $.model
      const editing = model.page === "connection" && model.subject !== null
      return $.set(editing
        ? { ...model, open: true }
        : { ...model, open: true, subject: null, first: null, page: "reading", removeOpen: null, removing: null })
        .run(HtmlCommand.scrollIntoView(panel, () => Component.noop, { block: "start" }))
    },
    PickedMotif: ($, { motif }) => ({ ...$.model, filter: motif }),
    OpenedStory: ($, { story }) => $.model.busy ? $.model
      : { ...$.model, subject: keyOfStory(story), first: null, page: "reading", removeOpen: null, removing: null },
    // A saved connection opens in the catalogue's own order; only the stored key says which pair it is.
    OpenedConnection: ($, { key }) => ({ ...$.model, subject: key, first: null, page: "connection", removeOpen: null, removing: null }),
    BackToExamples: ($) => ({ ...$.model, subject: null, first: null, page: "reading", removeOpen: null, removing: null }),
    ReturnedToDream: ($) => ({ ...$.model, open: false, subject: null, first: null, page: "reading", removeOpen: null, removing: null }),
    ClickedConnect: ($) => $.model.subject === null || $.model.busy ? $.model : { ...$.model, page: "connection" },
    // Back to where the connection was opened from: the two readings for a pair, the reading for a story.
    // A held story's reading is not shown, so its connection leads back to the examples.
    ClickedBack: ($) => {
      const { model } = $
      if (model.busy) return $.model
      if (heldKey(model.subject)) return { ...model, subject: null, first: null, page: "reading", removeOpen: null, removing: null }
      return { ...model, page: isPair(model.subject) ? "pair" : "reading", removeOpen: null, removing: null }
    },
    ClickedCompare: ($) => $.model.subject === null || $.model.busy || isPair($.model.subject)
      ? $.model : { ...$.model, page: "compare", removeOpen: null, removing: null },
    // From choosing, back to the reading of the story being compared.
    ClickedBackFromCompare: ($) => ({ ...$.model, page: "reading", removeOpen: null, removing: null }),
    // The same stored key whichever story began the comparison, so it is the same
    // connection. The story it began from is kept, to be shown first.
    ChoseOther: ($, { story }) => {
      const { model } = $
      const from = subjectAt(model.subject)
      const key = from !== undefined && from.kind === "story" ? subjectKey({ kind: "pair", story: from.story, other: story }) : null
      // A story held for review is never one half of a new comparison.
      return model.busy || model.page !== "compare" || key === null || from?.kind !== "story" || from.story === story || isHeld(story)
        ? model : { ...model, subject: key, first: from.story, page: "pair", removeOpen: null, removing: null }
    },
    // Choosing again keeps the story the comparison began from, so it can be
    // read first beside either of the others. A pair opened from My notes began
    // from neither: its lead is then the reading actually shown first.
    ChangedComparison: ($) => {
      const { model } = $
      const subject = subjectAt(model.subject)
      const lead = model.first ??
        (subject !== undefined && subject.kind === "pair" && model.subject !== null ? (readingsOf(model, model.subject)[0]?.id ?? null) : null)
      const key = lead === null ? null : keyOfStory(lead)
      return model.busy || key === null ? model
        : { ...model, subject: key, page: "compare", removeOpen: null, removing: null }
    },
    // Typing and clearing are the same kind of change: the first one starts from
    // what is shown and freezes the connection as it stood then.
    UpdatedText: ($, { key, text }) => redraft($, key, text),
    ClickedClear: ($, { key }) => redraft($, key, ""),
    // Only the person's own words are sent, on the base frozen when the draft began.
    RequestedSave: ($) => {
      const { model } = $
      const key = model.subject
      const subject = subjectAt(key)
      if (key === null || subject === undefined || model.busy || model.page !== "connection" || !connAt(model, key).touched ||
        loaded($.queries.notes) === null) return model
      const conn = connAt(model, key)
      if (prepareNote({ target: subject, text: conn.text, feelings: [] }) === null) return { ...model, word: Word.Invalid() }
      return $.set({ ...model, busy: true, writing: key, removeOpen: null, word: Word.None() }).run(WriteConnection.make({
        ownerId: $.props.ownerId, dreamId: $.props.dreamId, subject, text: conn.text, base: conn.base
      }))
    },
    // The removal has a stamp of its own. A draft begun on an older connection is built on that older one.
    ClickedRemove: ($) => {
      const { model } = $
      const key = model.subject
      if (key === null || model.busy || model.page !== "connection" || loaded($.queries.notes) === null) return model
      const conn = connAt(model, key)
      return { ...model, removeOpen: key, removing: conn.touched ? conn.base : stampAt($, key) }
    },
    CancelledRemove: ($) => ({ ...$.model, removeOpen: null, removing: null }),
    ConfirmedRemove: ($) => {
      const { model } = $
      const key = model.removeOpen
      const subject = subjectAt(key)
      if (key === null || subject === undefined || model.busy) return model
      return $.set({ ...model, busy: true, writing: key, removeOpen: null, removing: null, word: Word.None() })
        .run(RemoveConnection.make({ ownerId: $.props.ownerId, dreamId: $.props.dreamId, subject, base: model.removing }))
    },
    Wrote: ($, { outcome }) => {
      const { model } = $
      const key = model.writing
      const rest = { ...model, busy: false, writing: null }
      if (key === null) return rest
      if (outcome === null) return { ...rest, word: Word.Failed() }
      // Saved as written, or cleared: the draft is gone and the connection is what is saved.
      const done = (word: typeof Word.Type) => {
        forgetDraft($.props.ownerId, $.props.dreamId, key)
        // A removed connection gives way to what it was about. A held story's reading is not shown, so that is the examples.
        const held = heldKey(key)
        return {
          ...rest, word, stale: null,
          subject: word._tag === "Removed" && held ? null : model.subject,
          page: word._tag !== "Removed" ? model.page : held || !isPair(key) ? "reading" as const : "pair" as const,
          spent: { ...model.spent, [key]: true },
          conns: { ...model.conns, [key]: blank() }
        }
      }
      switch (outcome.status) {
        case "saved": return done(Word.Saved())
        case "cleared": return done(Word.Removed())
        // Changed elsewhere. The draft and its base stay; nothing was written over.
        case "stale": return { ...rest, word: Word.Stale(), stale: key }
        case "invalid": return { ...rest, word: Word.Invalid() }
      }
    },
    // Each settles only the conflict still on screen, with the side the person chose.
    ClickedKeepCurrent: ($, { key }) => {
      const conflict = loaded($.queries.notes)?.conflicts.find((entry) => entry.key === key)
      return $.model.busy || conflict === undefined ? $.model
        : $.set({ ...$.model, busy: true, word: Word.None() }).run(ResolveConnection.make({ ownerId: $.props.ownerId, conflict, side: "current" }))
    },
    ClickedKeepOther: ($, { key }) => {
      const conflict = loaded($.queries.notes)?.conflicts.find((entry) => entry.key === key)
      return $.model.busy || conflict === undefined ? $.model
        : $.set({ ...$.model, busy: true, word: Word.None() }).run(ResolveConnection.make({ ownerId: $.props.ownerId, conflict, side: "proposed" }))
    },
    // False: the conflict had changed since it was shown. It is read again before anything is chosen.
    // True: the kept side is this phone's connection now, so a draft still open for it is built,
    // from here on, on exactly that side — its words stay, it can be saved, and the copy this
    // phone keeps for a restart is built on that side too.
    Resolved: ($, { ok, key, stamp }) => {
      const { model } = $
      if (!ok) return { ...model, busy: false, word: Word.Failed() }
      const conn = connAt(model, key)
      if (conn.touched) {
        rememberDraft($.props.ownerId, $.props.dreamId, key, { text: conn.text, feelings: [] }, stamp)
      }
      return {
        ...model,
        busy: false,
        word: Word.Resolved(),
        conns: conn.touched ? { ...model.conns, [key]: { ...conn, base: stamp } } : model.conns,
        stale: model.stale === key ? null : model.stale
      }
    },
    // Drops the stale draft, whichever subject is open now.
    ClickedUseSaved: ($) => {
      const { model } = $
      const key = model.stale
      if (key === null || model.busy) return model
      forgetDraft($.props.ownerId, $.props.dreamId, key)
      return {
        ...model, stale: null, word: Word.None(), spent: { ...model.spent, [key]: true },
        conns: { ...model.conns, [key]: blank() }
      }
    },
    // Keeps the refused draft, built from here on the connection as it is shown now. Only ever
    // onto the version on screen, and only when the person asks; the next save is their own act.
    // The copy this phone keeps for a restart follows.
    ClickedKeepDraft: ($) => {
      const { model } = $
      const key = model.stale
      if (key === null || model.busy) return model
      const conn = connAt(model, key)
      const base = stampAt($, key)
      rememberDraft($.props.ownerId, $.props.dreamId, key, { text: conn.text, feelings: [] }, base)
      return {
        ...model,
        conns: { ...model.conns, [key]: { ...conn, base } },
        stale: null, word: Word.None()
      }
    },
    ClickedRetryLoad: ($) => ({ ...$.model, attempt: $.model.attempt + 1 }),
    ClickedDismiss: ($) => ({ ...$.model, word: Word.None(), draftKept: true }),
    // Said in the entry: a draft that did not reach this phone is kept in memory alone.
    DraftKept: ($, { wrote }) => ({ ...$.model, draftKept: wrote })
  },
  view: (h, model) => {
    const { open, filter, subject } = model
    const value = loaded(h.queries.notes)
    // Counted the way Self-reflection counts its notes: this entry's own connections only.
    const count = value?.notes.filter((note) => subjectOf(note.key) !== undefined).length ?? 0
    // Null while the notes are still opening or could not be read. Writing waits; reading does not.
    const writable = value !== null
    const locked = model.busy
    const notes = AsyncResult.match(h.queries.notes, {
      onInitial: () => h.p.class("tr-note").attr("role", "status").children(Spinner(h), "Opening your connections…"),
      onFailure: () => h.div.class("tr-stack").children(
        h.p.class("tr-note").attr("role", "alert").children(
          "Your saved connections couldn't be opened, so they can't be changed right now. The stories can still be read."
        ),
        Button(h, { variant: "tonal", size: "sm", onPress: Message.ClickedRetryLoad() }).children("Try again")
      ),
      onSuccess: () => null
    })
    return h.section.ref(panel).class("tr-card mythology explore-entry").attr("aria-label", "World Mythologies").children(
      // The same header as Self-reflection: a button naming the entry, with its state told.
      h.button.attrs({ type: "button", "aria-expanded": open ? "true" : "false" }).class("explore-head")
        .on("click", Message.Toggled()).children(
          h.span.class("tr-actions").children(
            Icon(h, ChevronRight),
            h.strong.children("World Mythologies"),
            h.small.children(
              count === 0 ? "Optional · Browse images and stories" : `Optional · ${count} ${count === 1 ? "connection" : "connections"}`
            )
          )
        ),
      open && h.div.class("tr-stack").children(
        ...notices(h, model),
        // The catalogue is on this phone and always readable. Only writing to a
        // connection needs the notes, so a failed read is said here and the
        // stories, their sources and the way around them go on.
        ...(notes === undefined ? [] : [notes]),
        subject !== null
          // A held story's reading is not shown: its connection is the only page it has.
          ? (model.page === "connection" && writable) || heldKey(subject)
            ? connection(h, model, subject, value, h.props.dreamText)
            : model.page === "compare"
              ? compare(h, subject, value, locked, h.props.theme)
              : isPair(subject)
                ? pair(h, model, subject, value, locked, writable)
                : reading(h, subject, value, locked, writable, h.props.theme)
          : [
            ExploreBanner(h, "library", h.props.theme),
            h.p.class("tr-note").children(
              "These stories come from different places, times and traditions. Choose an image to browse. You decide whether anything connects to your dream."
            ),
            h.div.class("tr-actions").attr("role", "group").attr("aria-label", "Filter by image").children(
              MOTIFS.map((motif) => h.button.attrs({
                type: "button", "aria-pressed": filter === motif.id ? "true" : "false"
              }).class("mn-btn", "mn-btn-sm", filter === motif.id ? "mn-btn-tonal" : "mn-btn-ghost")
                .on("click", Message.PickedMotif({ motif: motif.id })).children(MotifGlyph(h, motif.id), `${motif.label} (${storiesWith(motif.id).length})`))
            ),
            examples(h, filter, value, locked || !writable),
            // Only this entry's own notes and conflicts. Personal reflections are not this entry's.
            ...(value === null ? [] : [
              myNotes(h, model, value, locked),
              // Conflicts on a connection wait here. Nothing is settled by itself.
              ...value.conflicts.filter((conflict) => subjectOf(conflict.key) !== undefined)
                .map((conflict) => conflictView(h, titleOfKey(conflict.key), conflict, locked))
            ]),
            h.div.class("tr-actions").children(
              Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
            )
          ],
        // Removal asks first. Cancel keeps the connection as it is.
        Sheet(h, {
          open: model.removeOpen !== null,
          title: "Remove this connection?",
          description: `Remove just your connection to ${titleIn(model, model.removeOpen)}? The dream stays as it is.`,
          onRequestClose: () => Message.CancelledRemove(),
          children: [
            h.div.class("composer-actions").children(
              Button(h, { variant: "tonal", class: "mn-wide", onPress: Message.CancelledRemove() }).children("Cancel"),
              Button(h, { variant: "danger", class: "mn-wide", onPress: Message.ConfirmedRemove() }).children("Remove")
            )
          ]
        })
      )
    )
  }
}).pipe(Component.provide(Layer.mergeAll(ListDreamNotes.layer, WriteConnection.layer, RemoveConnection.layer, ResolveConnection.layer)))
