/**
 * World Mythologies on a saved dream: three curated examples, browsed by
 * image and read with their source, each with an optional personal
 * connection. The catalogue works offline. The passage online opens only
 * when the reader asks, and no link carries a dream, an owner or a note.
 *
 * A connection is one note per dream per story, read and written through
 * notes/Notes.ts like every other note. Its question comes from the story
 * but assumes nothing about the dream, and nothing here interprets the
 * dream: only the reader writes what fits. Each story keeps its own draft
 * and its own base, frozen when the draft began, so nothing is ever written
 * over a connection that changed elsewhere.
 *
 * Back keeps the chosen image; Return to dream closes the entry, also
 * keeping it. Drafts stay while the entry is open.
 */
import { Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ArrowLeft, Check, ChevronDown, ChevronRight, ExternalLink, Pencil, Trash2 } from "lucide"
import { Button, Icon, Notice, Sheet, Spinner, TextArea } from "../../../../packages/ui/src/index.ts"
import { DreamNote, noteKey, NOTE_LIMITS, prepareNote, type NoteKey } from "../../../../packages/domain/src/notes.ts"
import { JournalTag, paragraphs } from "../domain/Dream.ts"
import { ListDreamNotes } from "../notes/Reflection.ts"
import {
  NoteConflict, NoteWriteResult, removeNote, resolveNote, writeNote, SavedNote, type DreamNotes, type NoteStamp
} from "../notes/Notes.ts"
import { connectionTarget, MOTIFS, Motif, storiesWith, storyWith, StoryId } from "./Catalogue.ts"

// ---- What is read, and what is kept on screen -------------------------------------------------

type Notes = AsyncResult.AsyncResult<DreamNotes, unknown>
type At = { readonly model: Model; readonly queries: { readonly notes: Notes } }

/** A note as it was read: the revision and time a later write is built on. Null when no note existed. */
const Stamp = Schema.NullOr(Schema.Struct({ version: Schema.Number, updatedAt: Schema.Number }))
type Stamp = typeof Stamp.Type
const stampArg = (base: Stamp): NoteStamp => base === null ? undefined : base

/** One story's unsaved words. The base is frozen when the draft began and never read again at submit. */
const Conn = Schema.Struct({ touched: Schema.Boolean, text: Schema.String, base: Stamp })
const Conns = Schema.Struct({ "shipwrecked-sailor": Conn, "odyssey": Conn, "gilgamesh": Conn })
const blank = (): typeof Conn.Type => ({ touched: false, text: "", base: null })

/** The last thing the person was told about a write. */
const Word = UiSchema.TaggedEnum({ None: {}, Saved: {}, Removed: {}, Resolved: {}, Failed: {}, Stale: {}, Invalid: {} })

const Model = Schema.Struct({
  open: Schema.Boolean,
  filter: Motif,
  /** The story being read, or whose connection is open. */
  story: Schema.NullOr(StoryId),
  /** Reading the story, or writing the connection to it. */
  page: Schema.Literals(["reading", "connection"]),
  /** One per story, so a draft stays while another story is opened. */
  conns: Conns,
  busy: Schema.Boolean,
  writing: Schema.NullOr(StoryId),
  /** The story whose save was refused because its connection had moved on. */
  stale: Schema.NullOr(StoryId),
  removeOpen: Schema.NullOr(StoryId),
  /** The connection the pending removal is built on: frozen when the question was asked. */
  removing: Stamp,
  word: Word,
  attempt: Schema.Number
})
type Model = typeof Model.Type

const Message = UiSchema.TaggedEnum({
  Toggled: {},
  PickedMotif: { motif: Motif },
  OpenedStory: { story: StoryId },
  /** From My notes straight into that story's editor. */
  OpenedConnection: { story: StoryId },
  BackToExamples: {},
  ReturnedToDream: {},
  /** From the reading to the story's question. */
  ClickedConnect: {},
  /** From the connection back to the reading. The draft stays. */
  ClickedBack: {},
  UpdatedText: { story: StoryId, text: Schema.String },
  ClickedClear: { story: StoryId },
  RequestedSave: {},
  ClickedRemove: {},
  CancelledRemove: {},
  ConfirmedRemove: {},
  /** Null when the write itself failed. */
  Wrote: { outcome: Schema.NullOr(NoteWriteResult) },
  ClickedKeepCurrent: { key: Schema.String },
  ClickedKeepOther: { key: Schema.String },
  Resolved: { ok: Schema.Boolean },
  ClickedUseSaved: {},
  ClickedRetryLoad: {},
  ClickedDismiss: {}
})
type Message = typeof Message.Type

type H = Html.H<Message>

const init = (): Model => ({
  open: false,
  filter: "boat",
  story: null,
  page: "reading",
  conns: { "shipwrecked-sailor": blank(), odyssey: blank(), gilgamesh: blank() },
  busy: false,
  writing: null,
  stale: null,
  removeOpen: null,
  removing: null,
  word: Word.None(),
  attempt: 0
})

const loaded = (notes: Notes): DreamNotes | null => AsyncResult.isSuccess(notes) ? notes.value : null

/** The story behind a note key, if it is one of these stories' connections. */
const storyOf = (key: string): StoryId | undefined => key.startsWith("story:")
  ? ([ "shipwrecked-sailor", "odyssey", "gilgamesh" ] as const).find((id) => key === noteKey(connectionTarget(id)))
  : undefined

/** A story's own notes only. Personal reflections and conflicts are not this entry's to show or settle. */
const savedIn = (value: DreamNotes | null, story: StoryId): SavedNote | undefined =>
  value?.notes.find((note) => note.key === noteKey(connectionTarget(story)))
const conflictIn = (value: DreamNotes | null, story: StoryId): NoteConflict | undefined =>
  value?.conflicts.find((conflict) => storyOf(conflict.key) === story)
const stampOf = (saved: SavedNote | undefined): Stamp =>
  saved === undefined ? null : { version: saved.version, updatedAt: saved.updatedAt }

/** What the editor shows: the person's unsaved words, or else the connection as saved. */
const shown = (model: Model, story: StoryId, value: DreamNotes | null): string =>
  model.conns[story].touched ? model.conns[story].text : savedIn(value, story)?.text ?? ""

const tooLong = (text: string): boolean => text.trim().length > NOTE_LIMITS.textMaxLength

// ---- Query and commands -----------------------------------------------------------------------

const stampAt = ($: At, story: StoryId): Stamp => stampOf(savedIn(loaded($.queries.notes), story))

/** Reads the clock in an effect, then writes. A write that throws answers null. */
const attempt = <A>(write: (now: number) => Promise<A>) =>
  Effect.flatMap(Effect.sync(() => Date.now()), (now) =>
    Effect.match(Effect.tryPromise(() => write(now)), {
      onSuccess: (outcome: A) => outcome,
      onFailure: () => null
    }))

export class WriteConnection extends Command.Service<WriteConnection>()("somna/myths/notes/Write", {
  args: { ownerId: Schema.String, dreamId: Schema.String, story: StoryId, text: Schema.String, base: Stamp },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId, story, text, base }) =>
    Effect.map(
      attempt((now) =>
        writeNote(ownerId, dreamId, { target: connectionTarget(story), text, feelings: [] }, stampArg(base), now)),
      (outcome) => Message.Wrote({ outcome }))))
}

export class RemoveConnection extends Command.Service<RemoveConnection>()("somna/myths/notes/Remove", {
  args: { ownerId: Schema.String, dreamId: Schema.String, story: StoryId, base: Stamp },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId, story, base }) =>
    Effect.map(
      attempt((now) => removeNote(ownerId, dreamId, noteKey(connectionTarget(story)), stampArg(base), now)),
      (outcome) => Message.Wrote({ outcome }))))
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
      (ok) => Message.Resolved({ ok }))))
}

/**
 * The person's words for a story. The first change, whether typed or cleared,
 * freezes the base: a connection that was absent then stays absent for that
 * draft, and one at revision 3 stays at 3.
 */
const redraft = ($: At, story: StoryId, text: string): Model => {
  const { model } = $
  if (model.busy || model.story !== story || model.page !== "connection" || loaded($.queries.notes) === null) return model
  const conn = model.conns[story]
  return { ...model, conns: { ...model.conns, [story]: { touched: true, text, base: conn.touched ? conn.base : stampAt($, story) } } }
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

/** The story a refused save was for, when it is still known. */
const refused = (model: Model): StoryId | null => model.writing ?? model.stale

/** What the person was last told about a write. Shown wherever they are in the entry. */
const notices = (h: H, model: Model) => {
  const locked = model.busy
  const word = model.word._tag
  const story = refused(model)
  return [
    locked && Notice(h, { tone: "info", children: [Spinner(h), "Saving on this device…"] }),
    word === "Saved" && Notice(h, { tone: "success", children: ["Saved on this device.", dismiss(h)] }),
    word === "Removed" && Notice(h, { tone: "success", children: ["Connection removed. The dream stays as it is.", dismiss(h)] }),
    word === "Resolved" && Notice(h, { tone: "success", children: ["That version is kept.", dismiss(h)] }),
    word === "Failed" && Notice(h, { tone: "error", alert: true, children: [
      "Couldn't save. Your words are still here. Try again.", dismiss(h)
    ] }),
    // Nothing was written over. A draft stays until the person decides what to do with it.
    word === "Stale" && Notice(h, { tone: "offline", children: [
      "This connection changed on another device. Nothing was written over, and any draft of yours is still here.",
      Button(h, { size: "sm", variant: "quiet", disabled: locked, onPress: Message.ClickedUseSaved() }).children("Use the saved connection")
    ] }),
    word === "Invalid" && Notice(h, { tone: "error", alert: true, children: [
      story !== null && tooLong(model.conns[story].text)
        ? `Use up to ${NOTE_LIMITS.textMaxLength} characters.`
        : "Write something to keep a connection.",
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
        h.span.attr("aria-hidden", "true").children(""),
        // Wraps on a narrow screen; the place and line stay under the title.
        h.span.class("tr-copy").children(
          h.small.children(story.place),
          h.strong.children(story.title),
          h.small.children(savedIn(value, story.id) === undefined ? story.sub : `${story.sub} · has your connection`)
        ),
        h.span.attr("aria-hidden", "true").children("›")
      ))
  )
}

/** Saved connections, each reopening its story. Personal reflections are listed where they are written. */
const myNotes = (h: H, value: DreamNotes, locked: boolean) => {
  const own = value.notes.filter((note) => storyOf(note.key) !== undefined)
  // Nothing at all for a dream with only personal reflections.
  if (own.length === 0) return null
  return h.section.class("tr-entry").attr("aria-label", "My notes").children(
    h.h3.children("My notes"),
    h.div.class("tr-actions").children(...own.flatMap((note) => {
      const story = storyWith(storyOf(note.key)!)
      return story === undefined ? [] : [Button(h, {
        variant: "quiet", size: "sm", disabled: locked, onPress: Message.OpenedConnection({ story: story.id })
      }).children(`${story.title}: ${note.text.length > 80 ? note.text.slice(0, 80) + "…" : note.text}`)]
    })),
    own.some((note) => note.pending) && h.small.children("Waiting to sync")
  )
}

/** One story as a short reading, with its source on request. */
const reading = (h: H, id: StoryId, value: DreamNotes | null, locked: boolean, writable: boolean) => {
  const story = storyWith(id)
  if (story === undefined) return [h.p.class("tr-note").children("That story isn't in this catalogue.")]
  const saved = savedIn(value, id)
  return [
    h.section.class("tr-entry").attr("aria-label", "Short reading").children(
      h.p.class("tr-note").children(`${story.place} · Short reading`),
      h.h3.children(story.title),
      h.p.children(story.copy),
      h.details.children(
        h.summary.children("Source & context"),
        h.p.class("tr-note").children(story.ref),
        h.p.class("tr-note").children("This sample retells one passage. Other versions may differ."),
        // Opens online, in a new tab, only when pressed. The link carries nothing but the address.
        h.a.attrs({ href: story.url, target: "_blank", rel: "noopener noreferrer" })
          .children(Icon(h, ExternalLink), `Read the passage online: ${story.title} (opens in a new tab)`)
      )
    ),
    // The story asks one question about the dream. Nothing is answered for the person.
    Button(h, { variant: "primary", size: "sm", disabled: locked || !writable, onPress: Message.ClickedConnect() })
      .children(Icon(h, Pencil), saved === undefined ? "Reflect on this story" : "Your connection"),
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

/** My connection to one story: its question, the dream and the reading to revisit, and the person's own words. */
const connection = (h: H, model: Model, story: StoryId, value: DreamNotes | null, dreamText: string) => {
  const entry = storyWith(story)
  if (entry === undefined) return [h.p.class("tr-note").children("That story isn't in this catalogue.")]
  const conn = model.conns[story]
  const saved = savedIn(value, story)
  const conflict = conflictIn(value, story)
  const text = shown(model, story, value)
  const locked = model.busy
  const valid = prepareNote({ target: connectionTarget(story), text, feelings: [] }) !== null
  const parts = dreamParts(dreamText)
  return [
    h.section.class("tr-entry").attr("aria-label", "My connection").children(
      h.p.class("tr-note").children(entry.title),
      h.h3.children("My connection"),
      // Always here, also when a conflict has taken the editor's place.
      h.div.class("tr-actions").children(
        Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedBack() })
          .children(Icon(h, ArrowLeft), "Back to the reading")
      ),
      h.details.children(
        h.summary.children("Revisit the dream and reading"),
        parts.length === 0
          ? h.p.class("tr-note").children("This dream has no written text on this phone.")
          : h.blockquote.children(parts.map((part) => h.p.children(part))),
        h.p.class("tr-note").children(`${entry.title} · ${entry.copy}`)
      ),
      // The story's question is the only prompt. It assumes nothing about the dream, and nothing interprets it.
      conflict === undefined && h.form.class("tr-stack").on("submit", Message.RequestedSave()).children(
        TextArea(h, {
          key: "connection:" + story,
          label: entry.prompt,
          value: text,
          error: tooLong(text) ? `Use up to ${NOTE_LIMITS.textMaxLength} characters.` : null,
          rows: 3,
          maxlength: NOTE_LIMITS.textMaxLength,
          placeholder: "Write in your own words…",
          disabled: locked,
          onUpdate: (words) => Message.UpdatedText({ story, text: words })
        }),
        h.p.class("tr-note").children("Nothing here interprets your dream. Write only what fits for you."),
        h.div.class("tr-actions").children(
          text !== "" && Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedClear({ story }) })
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
      conflictView(h, entry.title, conflict, locked),
      conn.touched && h.p.class("tr-note").children("Your draft is still here. Save it once you've chosen.")
    )
  ]
}

// ---- Component --------------------------------------------------------------------------------

export const Mythologies = Html.component({
  name: "DreamMythologies",
  props: Schema.Struct({ ownerId: Schema.String, dreamId: Schema.String, dreamText: Schema.String }),
  model: Model,
  message: Message,
  restore: false,
  queries: {
    notes: { query: ListDreamNotes, args: ({ props, model }) => ({ ownerId: props.ownerId, dreamId: props.dreamId, attempt: model.attempt }) }
  }
}).make({
  init,
  update: {
    Toggled: ($) => ({ ...$.model, open: !$.model.open, story: null, page: "reading", removeOpen: null, removing: null }),
    PickedMotif: ($, { motif }) => ({ ...$.model, filter: motif }),
    OpenedStory: ($, { story }) => ({ ...$.model, story, page: "reading" }),
    OpenedConnection: ($, { story }) => ({ ...$.model, story, page: "connection" }),
    BackToExamples: ($) => ({ ...$.model, story: null, page: "reading" }),
    ReturnedToDream: ($) => ({ ...$.model, open: false, story: null, page: "reading", removeOpen: null, removing: null }),
    ClickedConnect: ($) => $.model.story === null || $.model.busy ? $.model : { ...$.model, page: "connection" },
    ClickedBack: ($) => $.model.busy ? $.model : { ...$.model, page: "reading", removeOpen: null, removing: null },
    // Typing and clearing are the same kind of change: the first one starts from
    // what is shown and freezes the connection as it stood then.
    UpdatedText: ($, { story, text }) => redraft($, story, text),
    ClickedClear: ($, { story }) => redraft($, story, ""),
    // Only the person's own words are sent, on the base frozen when the draft began.
    RequestedSave: ($) => {
      const { model } = $
      const story = model.story
      if (story === null || model.busy || model.page !== "connection" || !model.conns[story].touched ||
        loaded($.queries.notes) === null) return model
      const conn = model.conns[story]
      if (prepareNote({ target: connectionTarget(story), text: conn.text, feelings: [] }) === null) {
        return { ...model, word: Word.Invalid() }
      }
      return $.set({ ...model, busy: true, writing: story, removeOpen: null, word: Word.None() }).run(WriteConnection.make({
        ownerId: $.props.ownerId, dreamId: $.props.dreamId, story, text: conn.text, base: conn.base
      }))
    },
    // The removal has a stamp of its own. A draft begun on an older connection is built on that older one.
    ClickedRemove: ($) => {
      const { model } = $
      const story = model.story
      return story === null || model.busy || model.page !== "connection" || loaded($.queries.notes) === null ? model
        : { ...model, removeOpen: story, removing: model.conns[story].touched ? model.conns[story].base : stampAt($, story) }
    },
    CancelledRemove: ($) => ({ ...$.model, removeOpen: null, removing: null }),
    ConfirmedRemove: ($) => {
      const { model } = $
      const story = model.removeOpen
      if (story === null || model.busy) return model
      return $.set({ ...model, busy: true, writing: story, removeOpen: null, removing: null, word: Word.None() })
        .run(RemoveConnection.make({ ownerId: $.props.ownerId, dreamId: $.props.dreamId, story, base: model.removing }))
    },
    Wrote: ($, { outcome }) => {
      const { model } = $
      const story = model.writing
      const rest = { ...model, busy: false, writing: null }
      if (story === null) return rest
      if (outcome === null) return { ...rest, word: Word.Failed() }
      // Saved as written, or cleared: the draft is gone and the connection is what is saved.
      const done = (word: typeof Word.Type) => ({
        ...rest, word, stale: null, page: word._tag === "Removed" ? "reading" as const : model.page,
        conns: { ...model.conns, [story]: { touched: false, text: "", base: null } }
      })
      switch (outcome.status) {
        case "saved": return done(Word.Saved())
        case "cleared": return done(Word.Removed())
        // Changed elsewhere. The draft and its base stay; nothing was written over.
        case "stale": return { ...rest, word: Word.Stale(), stale: story }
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
    Resolved: ($, { ok }) => ({ ...$.model, busy: false, word: ok ? Word.Resolved() : Word.Failed() }),
    // Drops the stale draft, whichever story is open now.
    ClickedUseSaved: ($) => {
      const { model } = $
      const story = model.stale
      return story === null || model.busy ? model
        : { ...model, stale: null, word: Word.None(), conns: { ...model.conns, [story]: blank() } }
    },
    ClickedRetryLoad: ($) => ({ ...$.model, attempt: $.model.attempt + 1 }),
    ClickedDismiss: ($) => ({ ...$.model, word: Word.None() })
  },
  view: (h, model) => {
    const { open, filter, story } = model
    const value = loaded(h.queries.notes)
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
    return h.section.class("tr-card mythology").attr("aria-label", "World Mythologies").children(
      h.button.attrs({ type: "button", "aria-expanded": open ? "true" : "false" }).class("tr-lesson")
        .on("click", Message.Toggled()).children(
          Icon(h, open ? ChevronDown : ChevronRight),
          h.span.class("tr-copy").children(
            h.strong.children("World Mythologies"),
            h.small.children("Optional · Browse symbols and stories")
          ),
          h.span.attr("aria-hidden", "true").children("")
        ),
      open && h.div.class("tr-stack").children(
        ...notices(h, model),
        // The catalogue is on this phone and always readable. Only writing to a
        // connection needs the notes, so a failed read is said here and the
        // stories, their sources and the way around them go on.
        ...(notes === undefined ? [] : [notes]),
        story !== null
          ? model.page === "connection" && writable
            ? connection(h, model, story, value, h.props.dreamText)
            : reading(h, story, value, locked, writable)
          : [
            h.p.class("tr-note").children("Choose an image. Explore how it appears in different stories."),
            h.div.class("tr-actions").attr("role", "group").attr("aria-label", "Filter by image").children(
              MOTIFS.map((motif) => h.button.attrs({
                type: "button", "aria-pressed": filter === motif.id ? "true" : "false"
              }).class("mn-btn", "mn-btn-sm", filter === motif.id ? "mn-btn-tonal" : "mn-btn-ghost")
                .on("click", Message.PickedMotif({ motif: motif.id })).children(`${motif.label} (${storiesWith(motif.id).length})`))
            ),
            examples(h, filter, value, locked || !writable),
            // Only a story's own notes and conflicts. Personal reflections are not this entry's.
            ...(value === null ? [] : [
              myNotes(h, value, locked),
              // Conflicts on a connection wait here, beside the story. Nothing is settled by itself.
              ...value.conflicts.filter((conflict) => storyOf(conflict.key) !== undefined)
                .map((conflict) => conflictView(h, storyWith(storyOf(conflict.key)!)?.title ?? "a story", conflict, locked))
            ]),
            h.div.class("tr-actions").children(
              Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
            )
          ],
        // Removal asks first. Cancel keeps the connection as it is.
        Sheet(h, {
          open: model.removeOpen !== null,
          title: "Remove this connection?",
          description: "Remove just your connection to this story? The dream stays as it is.",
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
