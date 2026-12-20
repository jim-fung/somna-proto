/**
 * Self-reflection for one saved dream: three personal prompts the person may
 * answer in their own words or skip, then an optional Jungian lens of three
 * more. The personal layer always comes first and the lens needs nothing
 * from it. Its questions are open: no diagnosis, no set meaning, no sample
 * wording, only the person's own life, kin, language and culture.
 *
 * Every prompt, on either layer, keeps its own draft and base. Notes are read and written only through
 * notes/Notes.ts, so they live beside the dream, sync with the journal and
 * are purged with it. Nothing here touches the dream itself.
 *
 * A draft belongs to one prompt and stays until it is saved or the person
 * drops it. Nothing is ever written over a note that changed elsewhere: a
 * conflict is put to the person with both sides shown.
 */
import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, Query, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Check, ChevronRight, Trash2 } from "lucide"
import { Button, ExploreBanner, Icon, Notice, Sheet, Spinner, TagGroup, TextArea, Theme } from "../../../../packages/ui/src/index.ts"
import { DreamNote, NOTE_LIMITS, prepareNote, WAKING_FEELINGS, type NoteKey } from "../../../../packages/domain/src/notes.ts"
import { NoteDraftRow } from "../../../../packages/database/browser/index.ts"
import { JournalTag } from "../domain/Dream.ts"
import { forgetDraft, onDraftWrite, readDrafts, rememberDraft } from "./Drafts.ts"
import {
  loadDreamNotes, NoteConflict, NoteWriteResult, removeNote, resolveNote, SavedNote, writeNote,
  type NoteStamp
} from "./Notes.ts"

/** The two layers, personal first. Named apart from Effect's Layer. */
const Stratum = Schema.Literals(["personal", "lens"])
type Stratum = typeof Stratum.Type
const PERSONAL = ["waking", "residue", "associations"] as const
const LENS = ["shadow", "archetypes", "ancestry"] as const

/**
 * The prompts, in tab order. Waking alone offers feelings. None offers
 * sample wording or a meaning.
 */
export const PROMPTS = [
  {
    layer: "personal", topic: "waking", tab: "On waking", label: "Waking feelings", question: "How did you feel when you woke?",
    hint: "Notice what stayed with you after waking.", feelings: true
  },
  {
    layer: "personal", topic: "residue", tab: "Day residue", label: "Day residue",
    question: "What from yesterday found its way into the dream?",
    hint: "Day residue can be as small as a sound, a face or something you saw in passing.", feelings: false
  },
  {
    layer: "personal", topic: "associations", tab: "My associations", label: "My associations",
    question: "What in this dream brings something to mind for you?",
    hint: "Start with a memory, an image or a feeling of your own.", feelings: false
  },
  {
    layer: "lens", topic: "shadow", tab: "Shadow", label: "Shadow",
    question: "What, if anything, in this dream is a part of yourself you rarely show?",
    hint: "Shadow work can begin with a part of yourself you rarely show. You decide if that idea fits.", feelings: false
  },
  {
    layer: "lens", topic: "archetypes", tab: "Archetypes", label: "Archetypes",
    question: "Is there a role in this dream, such as a guide or a stranger, that you know from stories of your own life?",
    hint: "Name a recurring role in your own words. No role is set here for you.", feelings: false
  },
  {
    layer: "lens", topic: "ancestry", tab: "Ancestry", label: "Ancestry",
    question: "Whose stories, if any, shape what this dream brings up for you?",
    hint: "Consider family, chosen kin, language, a place or a culture you know. You can leave this question open.", feelings: false
  }
] as const

const Topic = Schema.Literals([...PERSONAL, ...LENS])
type Topic = typeof Topic.Type

export const reflectionKey = (topic: Topic): NoteKey => `topic:${topic}`
/** The prompt a note key belongs to, if it is one of these. */
export const topicOf = (key: string): Topic | undefined =>
  PROMPTS.find((prompt) => reflectionKey(prompt.topic) === key)?.topic
const promptOf = (topic: Topic) => PROMPTS.find((prompt) => prompt.topic === topic)!
/** The prompts of one layer, in tab order. */
const promptsOf = (layer: Stratum) => PROMPTS.filter((prompt) => prompt.layer === layer)
/** Earlier notes from the personal layer only. */
const earlierIn = (value: DreamNotes) =>
  value.notes.filter((note) => PERSONAL.some((topic) => reflectionKey(topic) === note.key))

// ---- What is read, and what is kept on screen -------------------------------------------------

const DreamNotes = Schema.Struct({ notes: Schema.Array(SavedNote), conflicts: Schema.Array(NoteConflict) })
type DreamNotes = typeof DreamNotes.Type
type Notes = AsyncResult.AsyncResult<DreamNotes, unknown>

const Draft = Schema.Struct({ text: Schema.String, feelings: Schema.Array(Schema.String) })
type Draft = typeof Draft.Type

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
const Stamps = Schema.Struct({ waking: Stamp, residue: Stamp, associations: Stamp, shadow: Stamp, archetypes: Stamp, ancestry: Stamp })

/** The last thing the person was told about a write. */
const Word = UiSchema.TaggedEnum({ None: {}, Saved: {}, Removed: {}, Resolved: {}, Failed: {}, Stale: {}, Invalid: {} })

const Model = Schema.Struct({
  /** Whether the entry is open. */
  expanded: Schema.Boolean,
  /** The layer shown. The personal one comes first; the lens is opened on request. */
  layer: Stratum,
  /** The prompt being answered, always on the layer shown. Null shows the notes alone. */
  open: Schema.NullOr(Topic),
  /** Per prompt: whether these are the person's unsaved words rather than the saved note. */
  touched: Schema.Struct({
    waking: Schema.Boolean, residue: Schema.Boolean, associations: Schema.Boolean,
    shadow: Schema.Boolean, archetypes: Schema.Boolean, ancestry: Schema.Boolean
  }),
  /** Per prompt: whether a draft here was already saved, removed or dropped in this visit. */
  spent: Schema.Struct({
    waking: Schema.Boolean, residue: Schema.Boolean, associations: Schema.Boolean,
    shadow: Schema.Boolean, archetypes: Schema.Boolean, ancestry: Schema.Boolean
  }),
  drafts: Schema.Struct({
    waking: Draft, residue: Draft, associations: Draft, shadow: Draft, archetypes: Draft, ancestry: Draft
  }),
  /** Per prompt: the note as it was when the draft began. Frozen, never read again at submit. */
  base: Stamps,
  busy: Schema.Boolean,
  /** The prompt a write is for. */
  writing: Schema.NullOr(Topic),
  /** The prompt whose save was refused because the note had moved on. */
  stale: Schema.NullOr(Topic),
  removeOpen: Schema.NullOr(Topic),
  /** The note the pending removal is built on: frozen when the question was asked. */
  removing: Stamp,
  word: Word,
  /** Whether the last draft write or clear reached this phone. */
  draftKept: Schema.Boolean,
  attempt: Schema.Number
})
type Model = typeof Model.Type

const panel = Html.ref("Reflection", "section")

/** What this entry tells DreamPage: the sibling section is opened by their common parent. */
export const ReflectionEvents = UiSchema.TaggedEnum({ OpenedMythologies: {} })

const Message = UiSchema.TaggedEnum({
  /** Opens or closes the entry. */
  Toggled: {},
  /** The entry opened on arrival: it is brought into view, once, without taking focus. */
  Arrived: {},
  /** Drafts this phone kept from an earlier visit, once the notes could be read. */
  Restored: { drafts: Schema.Array(NoteDraftRow) },
  ClickedTab: { topic: Topic },
  UpdatedText: { topic: Topic, text: Schema.String },
  ToggledFeelings: { topic: Topic, feelings: Schema.Array(Schema.String) },
  ClickedClear: { topic: Topic },
  ClickedSkip: {},
  ClickedLens: {},
  ClickedPersonal: {},
  ClickedMythologies: {},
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
  /** Re-bases the refused draft on the note as it is shown now, keeping the words. */
  ClickedKeepDraft: {},
  ClickedRetryLoad: {},
  ClickedDismiss: {},
  /** Whether the last draft write or clear reached this phone. */
  DraftKept: { wrote: Schema.Boolean }
})
type Message = typeof Message.Type

type H = Html.H<Message>
type At = {
  readonly model: Model
  readonly queries: { readonly notes: Notes }
  readonly props: { readonly ownerId: string; readonly dreamId: string }
}

const emptyDraft = (): Draft => ({ text: "", feelings: [] })
const init = (): Model => ({
  expanded: false,
  layer: "personal",
  open: null,
  touched: { waking: false, residue: false, associations: false, shadow: false, archetypes: false, ancestry: false },
  spent: { waking: false, residue: false, associations: false, shadow: false, archetypes: false, ancestry: false },
  drafts: {
    waking: emptyDraft(), residue: emptyDraft(), associations: emptyDraft(),
    shadow: emptyDraft(), archetypes: emptyDraft(), ancestry: emptyDraft()
  },
  base: { waking: null, residue: null, associations: null, shadow: null, archetypes: null, ancestry: null },
  busy: false,
  writing: null,
  stale: null,
  removeOpen: null,
    removing: null,
    word: Word.None(),
    draftKept: true,
    attempt: 0
})

/** What a prompt shows: the person's unsaved words, or else the note as saved. */
const shown = (model: Model, topic: Topic, value: DreamNotes | null): Draft => {
  if (model.touched[topic]) return model.drafts[topic]
  const saved = savedIn(value, topic)
  return { text: saved?.text ?? "", feelings: saved === undefined ? [] : [...saved.feelings] }
}

const stampOf = (saved: SavedNote | undefined): Stamp =>
  saved === undefined ? null : { version: saved.version, updatedAt: saved.updatedAt }

/** A stamp as it was stored, read by this panel's own rule; anything else comes back as no note. */
const storedStamp = (base: Record<string, unknown> | null): Stamp =>
  Schema.is(Stamp)(base) ? base : null

/**
 * The first change to a prompt starts from everything it shows, so typing
 * keeps saved feelings and a feeling keeps saved words. That first change
 * also freezes the note as it stood then: a later save is built on it alone.
 */
const redraft = ($: At, topic: Topic, change: Partial<Draft>): Model => {
  const { model } = $
  const value = loaded($.queries.notes)
  const first = !model.touched[topic]
  const next = {
    ...model,
    touched: { ...model.touched, [topic]: true },
    drafts: { ...model.drafts, [topic]: { ...shown(model, topic, value), ...change } },
    base: first ? { ...model.base, [topic]: stampOf(savedIn(value, topic)) } : model.base
  }
  rememberDraft($.props.ownerId, $.props.dreamId, reflectionKey(topic), next.drafts[topic], next.base[topic])
  return next
}

/** What was read of the notes, or null while they are not available. */
const loaded = (notes: Notes): DreamNotes | null => AsyncResult.isSuccess(notes) ? notes.value : null

const savedIn = (value: DreamNotes | null, topic: Topic): SavedNote | undefined =>
  value?.notes.find((note) => note.key === reflectionKey(topic))
const conflictIn = (value: DreamNotes | null, topic: Topic): NoteConflict | undefined =>
  value?.conflicts.find((conflict) => topicOf(conflict.key) === topic)

const inputOf = (topic: Topic, draft: Draft) => ({ target: { kind: "topic", topic }, text: draft.text, feelings: draft.feelings })
const tooLong = (draft: Draft): boolean => draft.text.trim().length > NOTE_LIMITS.textMaxLength

// ---- Query and commands -----------------------------------------------------------------------

export class ListDreamNotes extends Query.Service<ListDreamNotes>()("somna/notes/List", {
  args: { ownerId: Schema.String, dreamId: Schema.String, attempt: Schema.Number },
  success: DreamNotes,
  error: Schema.Literal("unavailable"),
  staleTime: "30 seconds",
  tags: [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId }) => Effect.tryPromise({
    try: () => loadDreamNotes(ownerId, dreamId),
    catch: () => "unavailable" as const
  })))
}

const Where = { ownerId: Schema.String, dreamId: Schema.String, topic: Topic }
const stampArg = (base: Stamp): NoteStamp => base === null ? undefined : base

/** Reads the clock in an effect, then writes. A write that throws answers null. */
const attempt = <A>(write: (now: number) => Promise<A>) =>
  Effect.flatMap(Effect.sync(() => Date.now()), (now) =>
    Effect.match(Effect.tryPromise(() => write(now)), {
      onSuccess: (outcome: A) => outcome,
      onFailure: () => null
    }))

export class WriteNote extends Command.Service<WriteNote>()("somna/notes/Write", {
  args: { ...Where, text: Schema.String, feelings: Schema.Array(Schema.String), base: Stamp },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId, topic, text, feelings, base }) =>
    Effect.map(
      attempt((now) =>
        writeNote(ownerId, dreamId, { target: { kind: "topic", topic }, text, feelings }, stampArg(base), now)),
      (outcome) => Message.Wrote({ outcome }))))
}

export class RemoveNote extends Command.Service<RemoveNote>()("somna/notes/Remove", {
  args: { ...Where, base: Stamp },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, dreamId, topic, base }) =>
    Effect.map(
      attempt((now) => removeNote(ownerId, dreamId, reflectionKey(topic), stampArg(base), now)),
      (outcome) => Message.Wrote({ outcome }))))
}

/** The stamp of the side the person kept, exactly as it was shown, marked as chosen. Null when the choice clears the note. */
const chosenStamp = (conflict: NoteConflict, side: "current" | "proposed"): Stamp => {
  const note = side === "current" ? conflict.current : conflict.proposed
  return note === null ? null : { version: conflict.version, updatedAt: note.updatedAt, chosen: note }
}

/** Settles a conflict with the side as displayed: the note the server keeps, or the one it kept aside. */
export class ResolveNote extends Command.Service<ResolveNote>()("somna/notes/Resolve", {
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

/** The conflict as it is on screen now. Undefined once it is gone or has changed to another note. */
const conflictShown = ($: At, key: string): NoteConflict | undefined =>
  loaded($.queries.notes)?.conflicts.find((entry) => entry.key === key)

// ---- Views ------------------------------------------------------------------------------------

const wordsOf = (side: DreamNote | null): string => side === null ? "Cleared"
  : [side.feelings.join(" · "), side.text].filter(Boolean).join("\n") || "No words"

/** One conflict with both sides named. A cleared side is said to be cleared, never shown as empty words. */
const conflictView = (h: H, conflict: NoteConflict, locked: boolean) => {
  const topic = topicOf(conflict.key)
  return h.div.class("tr-entry").attr("role", "group").attr("aria-label", "Two versions of a note").children(
    h.p.children(`Two versions of ${topic === undefined ? "a note" : `“${promptOf(topic).label}”`} exist. Choose which one to keep.`),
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
}

const dismiss = (h: H) => Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedDismiss() }).children("Dismiss")

/** The answer to the open prompt, as a form. */
const editor = (h: H, model: Model, topic: Topic, value: DreamNotes | null) => {
  const prompt = promptOf(topic)
  const saved = savedIn(value, topic)
  const draft = shown(model, topic, value)
  const locked = model.busy
  const valid = prepareNote(inputOf(topic, draft)) !== null
  return h.form.class("tr-stack").on("submit", Message.RequestedSave()).children(
    prompt.feelings && TagGroup(h, {
      key: `feelings:${topic}`, items: WAKING_FEELINGS, value: draft.feelings, label: "Waking feelings", disabled: locked,
      onToggle: (feelings) => Message.ToggledFeelings({ topic, feelings: [...feelings] })
    }),
    TextArea(h, {
      key: `answer:${topic}`,
      label: prompt.question,
      value: draft.text,
      error: tooLong(draft) ? `Shorten your text to ${NOTE_LIMITS.textMaxLength} characters to save.` : null,
      rows: 3,
      description: `${draft.text.trim().length} / ${NOTE_LIMITS.textMaxLength} characters`,
      placeholder: "Write in your own words…",
      disabled: locked,
      onUpdate: (text) => Message.UpdatedText({ topic, text })
    }),
    h.p.class("tr-note").children(prompt.hint),
    h.div.class("tr-actions").children(
      draft.text !== "" && Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedClear({ topic }) })
        .children("Clear text"),
      saved === undefined
        ? Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedSkip() }).children("Skip for now")
        : Button(h, { variant: "quiet", size: "sm", disabled: locked, onPress: Message.ClickedRemove() })
          .children(Icon(h, Trash2), "Remove note")
    ),
    saved?.pending === true && h.small.children("Waiting to sync"),
    h.div.class("tr-actions").children(
      Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedSkip() }).children("Close"),
      Button(h, { type: "submit", variant: "primary", disabled: locked || !model.touched[topic] || !valid, focusableWhenDisabled: true })
        .children(Icon(h, Check), saved === undefined ? "Add note to dream" : "Update note")
    )
  )
}

/** Everything inside the entry once the notes were read. */
const inside = (h: H, model: Model, value: DreamNotes) => {
  const topic = model.open
  const locked = model.busy
  const openConflict = topic === null ? undefined : conflictIn(value, topic)
  const earlier = earlierIn(value)
  // This entry's own notes. Story connections belong to World Mythologies.
  const own = value.notes.filter((note) => topicOf(note.key) !== undefined)
  const word = model.word._tag
  return h.div.class("tr-stack").children(
    locked && Notice(h, { tone: "info", children: [Spinner(h), "Saving on this device…"] }),
    word === "Saved" && Notice(h, { tone: "success", children: ["Saved on this device.", dismiss(h)] }),
    word === "Removed" && Notice(h, { tone: "success", children: ["Note removed. The dream stays as it is.", dismiss(h)] }),
    word === "Resolved" && Notice(h, { tone: "success", children: ["That version is kept.", dismiss(h)] }),
    word === "Failed" && Notice(h, { tone: "error", alert: true, children: [
      "Couldn't save. Your words are still here. Try again.", dismiss(h)
    ] }),
    // Nothing was written over. A draft stays until the person decides what to do with it:
    // kept on the note as shown now, or dropped for the saved one.
    word === "Stale" && Notice(h, { tone: "offline", children: [
      "This note changed on another device. Nothing was written over, and any draft of yours is still here.",
      Button(h, { size: "sm", variant: "quiet", disabled: locked, onPress: Message.ClickedKeepDraft() }).children("Keep my draft"),
      Button(h, { size: "sm", variant: "quiet", disabled: locked, onPress: Message.ClickedUseSaved() }).children("Use the saved note")
    ] }),
    word === "Invalid" && Notice(h, { tone: "error", alert: true, children: [
      topic !== null && tooLong(model.drafts[topic])
        ? `Use up to ${NOTE_LIMITS.textMaxLength} characters.`
        : topic === "waking"
          ? "Write something, or choose at least one feeling."
          : "Write something in your own words.",
      dismiss(h)
    ] }),
    // The draft reaches this phone a moment later; when that fails, it is said, but nothing stops.
    !model.draftKept && Notice(h, { tone: "offline", children: [
      "A draft couldn't be written to storage just now. It stays in this app, and saving and removing still work.",
      dismiss(h)
    ] }),
    // A note that changed on another device is never replaced quietly: both sides wait for a choice.
    // Conflicts on these prompts alone; a story's conflict is settled where the story is.
    value.conflicts.filter((conflict) => conflict !== openConflict && topicOf(conflict.key) !== undefined)
      .map((conflict) => conflictView(h, conflict, locked)),
    // My notes: each one reopens its prompt. Only notes with a prompt here;
    // a story connection alone never opens an empty section.
    own.length > 0 && h.section.class("tr-entry").attr("aria-label", "My notes").children(
      h.h3.children("My notes"),
      h.div.class("tr-actions").children(...own.map((note) => {
        const of = topicOf(note.key)!
        const text = [note.feelings.join(" · "), note.text].filter(Boolean).join(" · ")
        return [Button(h, { variant: "quiet", size: "sm", disabled: locked, onPress: Message.ClickedTab({ topic: of }) })
          .children(`${promptOf(of).layer === "lens" ? "Jungian lens · " : ""}${promptOf(of).tab}: ${text.length > 80 ? text.slice(0, 80) + "…" : text}`)]
      })),
      // Only the notes listed here: a story note waiting to sync says nothing about these.
      own.some((note) => note.pending) && h.small.children("Waiting to sync")
    ),
    model.layer === "personal"
      ? [
        tabs(h, "personal", topic, value, locked),
        // A prompt in conflict asks for a choice first. Unsaved words wait until it is made.
        ...answer(h, model, topic, value, openConflict, locked),
        // The lens comes after the personal prompts and is opened only on request.
        h.div.class("tr-entry").attr("role", "group").attr("aria-label", "Jungian lens").children(
          h.h3.children("Jungian lens"),
          h.p.class("tr-note").children(
            "Optional. Three open questions on shadow, archetypes and ancestry, answered in your own context."
          ),
          Button(h, { variant: "tonal", size: "sm", disabled: locked, onPress: Message.ClickedLens() }).children("Open the Jungian lens")
        )
      ]
      : [
        h.div.class("tr-actions").children(
          Button(h, { variant: "ghost", size: "sm", disabled: locked, onPress: Message.ClickedPersonal() }).children("Back to personal notes")
        ),
        // Read-only, and from the personal layer alone. Nothing of another kind is shown here.
        earlier.length > 0 && h.details.children(
          h.summary.children(`My earlier reflections (${earlier.length})`),
          earlier.map((note) => h.blockquote.children(h.p.children(wordsOf(note))))
        ),
        h.p.class("tr-note").children(
          "Optional, and yours to judge. These are open questions, not a diagnosis or a fixed meaning."
        ),
        tabs(h, "lens", topic, value, locked),
        ...answer(h, model, topic, value, openConflict, locked),
        // World Mythologies is the sibling section; DreamPage opens it.
        Button(h, { variant: "tonal", size: "sm", disabled: locked, onPress: Message.ClickedMythologies() })
          .children("Browse World Mythologies")
      ]
  )
}

/** The prompts of one layer as pressed buttons. */
const tabs = (h: H, layer: Stratum, topic: Topic | null, value: DreamNotes, locked: boolean) =>
  h.div.class("tr-actions").attr("role", "group").attr("aria-label", layer === "personal" ? "Reflection prompts" : "Jungian lens").children(
    promptsOf(layer).map((prompt) => {
      const has = value.notes.some((note) => note.key === reflectionKey(prompt.topic))
      return h.button.attrs({
        type: "button", "aria-pressed": topic === prompt.topic ? "true" : "false"
      }).class("mn-btn", "mn-btn-sm", topic === prompt.topic ? "mn-btn-tonal" : "mn-btn-ghost")
        .disabled(locked).on("click", Message.ClickedTab({ topic: prompt.topic })).children(
          has ? "✓ " + prompt.tab : prompt.tab
        )
    })
  )

/** The open prompt, when it is on this layer: a conflict to settle first, or the editor. */
const answer = (
  h: H, model: Model, topic: Topic | null, value: DreamNotes, conflict: NoteConflict | undefined, locked: boolean
) => topic === null || promptOf(topic).layer !== model.layer ? []
  : conflict === undefined ? [editor(h, model, topic, value)]
  : [conflictView(h, conflict, locked),
    model.touched[topic] && h.p.class("tr-note").children("Your draft is still here. Save it once you've chosen.")]

// ---- Component --------------------------------------------------------------------------------

/**
 * The entry on a dream. Collapsed until opened, optional throughout, and
 * reading only: the dream above it is never changed from here.
 */
export const Reflection = Html.component({
  name: "DreamReflection",
  props: Schema.Struct({ ownerId: Schema.String, dreamId: Schema.String, openAt: Schema.Boolean, theme: Theme }),
  model: Model,
  message: Message,
  events: ReflectionEvents,
  restore: false,
  queries: {
    notes: { query: ListDreamNotes, args: ({ props, model }) => ({ ownerId: props.ownerId, dreamId: props.dreamId, attempt: model.attempt }) }
  }
}).make({
  // Open on arrival only when the Logbook asked for this section.
  init: ($) => ({ ...init(), expanded: $.props.openAt }),
  // Only when the Logbook asked for this section. A normal link, and every later save, leaves the view where it is.
  // Stored drafts come back once the notes could be read, since restoring builds on them.
  subscriptions: ({ props, queries }) => [
    props.openAt && Subscription.make("arrive", Stream.make(Message.Arrived())),
    Subscription.make("drafts", AsyncResult.isSuccess(queries.notes) ? props.ownerId : "", () =>
      AsyncResult.isSuccess(queries.notes)
        ? Stream.map(
          Stream.fromEffect(Effect.promise(() => readDrafts(props.ownerId, props.dreamId))),
          (stored) => Message.Restored({ drafts: stored }),
        )
        : Stream.empty),
    // A draft write or clear that failed is told here, in this section's words.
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
    Toggled: ($) => $.model.busy ? $.model : { ...$.model, expanded: !$.model.expanded },
    Arrived: ($) => $.set($.model).run(HtmlCommand.scrollIntoView(panel, () => Component.noop, { block: "start" })),
    // Stored drafts come back only where nothing has happened yet: what the
    // person typed, saved, removed or dropped in this visit stays as it is.
    // A stale base is restored as it stands, on a note waiting to be sent too:
    // saving such a draft is then refused as stale, and nothing is written over.
    Restored: ($, { drafts: stored }) => {
      let model = $.model
      for (const draft of stored) {
        const topic = topicOf(draft.key)
        if (topic === undefined || model.touched[topic] || model.spent[topic]) continue
        model = {
          ...model,
          touched: { ...model.touched, [topic]: true },
          drafts: { ...model.drafts, [topic]: { text: draft.text, feelings: [...draft.feelings] } },
          base: { ...model.base, [topic]: storedStamp(draft.base) },
        }
      }
      return model
    },
    // A note reopened from My notes lands on its own layer.
    ClickedTab: ($, { topic }) => $.model.busy ? $.model : { ...$.model, open: topic, layer: promptOf(topic).layer },
    // The lens is optional and needs no earlier note. Drafts on both layers stay where they are.
    ClickedLens: ($) => $.model.busy ? $.model : { ...$.model, layer: "lens", open: null, removeOpen: null, removing: null },
    ClickedPersonal: ($) => $.model.busy ? $.model
      : { ...$.model, layer: "personal", open: null, removeOpen: null, removing: null },
    // DreamPage, the sections' common parent, opens World Mythologies.
    ClickedMythologies: ($) => $.model.busy ? $.model : $.emit(ReflectionEvents.OpenedMythologies()),
    UpdatedText: ($, { topic, text }) => $.model.busy || $.model.open !== topic ? $.model : redraft($, topic, { text }),
    ToggledFeelings: ($, { topic, feelings }) => $.model.busy || $.model.open !== topic
      ? $.model : redraft($, topic, { feelings: [...feelings] }),
    ClickedClear: ($, { topic }) => $.model.busy ? $.model : redraft($, topic, { text: "" }),
    // Leaving a prompt keeps its words for when it is opened again.
    ClickedSkip: ($) => $.model.busy ? $.model : { ...$.model, open: null, removeOpen: null, removing: null },
    // Only the person's own words are sent, and only when the note rule accepts them.
    // The base is the one frozen when the draft began, never a fresh reading.
    RequestedSave: ($) => {
      const { model } = $
      const topic = model.open
      if (topic === null || model.busy || !model.touched[topic]) return model
      const draft = model.drafts[topic]
      if (prepareNote(inputOf(topic, draft)) === null) return { ...model, word: Word.Invalid() }
      return $.set({ ...model, busy: true, writing: topic, removeOpen: null, word: Word.None() }).run(WriteNote.make({
        ownerId: $.props.ownerId, dreamId: $.props.dreamId, topic, text: draft.text, feelings: [...draft.feelings], base: model.base[topic]
      }))
    },
    // The removal has a stamp of its own, taken when the question is asked. The
    // draft's base is never touched: a draft begun on an older note is still
    // built on that older note when it is saved.
    ClickedRemove: ($) => {
      const { model } = $
      const topic = model.open
      return topic === null || model.busy ? model
        : {
          ...model, removeOpen: topic,
          removing: model.touched[topic] ? model.base[topic] : stampOf(savedIn(loaded($.queries.notes), topic))
        }
    },
    CancelledRemove: ($) => ({ ...$.model, removeOpen: null, removing: null }),
    ConfirmedRemove: ($) => {
      const { model } = $
      const topic = model.removeOpen
      if (topic === null || model.busy) return model
      return $.set({ ...model, busy: true, writing: topic, removeOpen: null, removing: null, word: Word.None() }).run(RemoveNote.make({
        ownerId: $.props.ownerId, dreamId: $.props.dreamId, topic, base: model.removing
      }))
    },
    Wrote: ($, { outcome }) => {
      const { model } = $
      const topic = model.writing
      const rest = { ...model, busy: false, writing: null }
      if (topic === null) return rest
      if (outcome === null) return { ...rest, word: Word.Failed() }
      // Saved as written, or cleared: the draft is gone and the note is what is saved.
      const done = (word: typeof Word.Type, open: Model["open"]) => {
        forgetDraft($.props.ownerId, $.props.dreamId, reflectionKey(topic))
        const touched = { ...model.touched }
        touched[topic] = false
        return { ...rest, word, open, touched, spent: { ...model.spent, [topic]: true }, stale: null }
      }
      switch (outcome.status) {
        case "saved": return done(Word.Saved(), model.open)
        case "cleared": return done(Word.Removed(), null)
        // Changed elsewhere. The draft and its base stay; nothing was written over.
        case "stale": return { ...rest, word: Word.Stale(), stale: topic }
        case "invalid": return { ...rest, word: Word.Invalid() }
      }
    },
    // Each settles only the conflict still on screen, with the side the person chose.
    ClickedKeepCurrent: ($, { key }) => {
      const conflict = conflictShown($, key)
      return $.model.busy || conflict === undefined ? $.model
        : $.set({ ...$.model, busy: true, word: Word.None() }).run(ResolveNote.make({ ownerId: $.props.ownerId, conflict, side: "current" }))
    },
    ClickedKeepOther: ($, { key }) => {
      const conflict = conflictShown($, key)
      return $.model.busy || conflict === undefined ? $.model
        : $.set({ ...$.model, busy: true, word: Word.None() }).run(ResolveNote.make({ ownerId: $.props.ownerId, conflict, side: "proposed" }))
    },
    // False: the conflict had changed since it was shown. It is read again before anything is chosen.
    // True: the kept side is this phone's note now, so a draft still open for it is built, from here
    // on, on exactly that side — its words and feelings stay, it can be saved, and the copy this
    // phone keeps for a restart is built on that side too.
    Resolved: ($, { ok, key, stamp }) => {
      const { model } = $
      if (!ok) return { ...model, busy: false, word: Word.Failed() }
      const topic = topicOf(key)
      if (topic !== undefined && model.touched[topic]) {
        rememberDraft($.props.ownerId, $.props.dreamId, reflectionKey(topic), model.drafts[topic], stamp)
      }
      return {
        ...model,
        busy: false,
        word: Word.Resolved(),
        base: topic === undefined || !model.touched[topic] ? model.base : { ...model.base, [topic]: stamp },
        stale: model.stale === topic ? null : model.stale
      }
    },
    // Drops the stale draft, whichever prompt is open now, and shows the note as saved.
    ClickedUseSaved: ($) => {
      const { model } = $
      const topic = model.stale
      if (topic === null || model.busy) return model
      forgetDraft($.props.ownerId, $.props.dreamId, reflectionKey(topic))
      return {
        ...model, touched: { ...model.touched, [topic]: false }, base: { ...model.base, [topic]: null },
        spent: { ...model.spent, [topic]: true },
        stale: null, word: Word.None()
      }
    },
    // Keeps the refused draft, built from here on the note as it is shown now. Only ever onto
    // the version on screen, and only when the person asks; the next save is their own act.
    // The copy this phone keeps for a restart follows.
    ClickedKeepDraft: ($) => {
      const { model } = $
      const topic = model.stale
      if (topic === null || model.busy) return model
      const base = stampOf(savedIn(loaded($.queries.notes), topic))
      rememberDraft($.props.ownerId, $.props.dreamId, reflectionKey(topic), model.drafts[topic], base)
      return {
        ...model,
        base: { ...model.base, [topic]: base },
        stale: null, word: Word.None()
      }
    },
    ClickedRetryLoad: ($) => ({ ...$.model, attempt: $.model.attempt + 1 }),
    ClickedDismiss: ($) => ({ ...$.model, word: Word.None(), draftKept: true }),
    // Said in the section: a draft that did not reach this phone is kept in memory alone.
    DraftKept: ($, { wrote }) => ({ ...$.model, draftKept: wrote })
  },
  view: (h, model) => {
    const value = loaded(h.queries.notes)
    // Only this entry's own notes count. Story connections belong to World Mythologies.
    const count = value?.notes.filter((note) => topicOf(note.key) !== undefined).length ?? 0
    return h.section.ref(panel).class("tr-card reflection explore-entry").attr("aria-label", "Self-reflection").children(
      // The same header as World Mythologies: a button naming the entry, with its state told.
      h.button.attrs({ type: "button", "aria-expanded": model.expanded ? "true" : "false" }).class("explore-head")
        .on("click", Message.Toggled()).children(
          h.span.class("tr-actions").children(
            Icon(h, ChevronRight),
            h.strong.children("Self-reflection"),
            h.small.children(count === 0 ? "Optional" : `Optional · ${count} ${count === 1 ? "note" : "notes"}`)
          )
        ),
      // The mock's drawing over the open entry: the reflection shore, or the lens crossing.
      model.expanded && ExploreBanner(h, model.layer === "lens" ? "lens" : "reflection", h.props.theme),
      model.expanded && AsyncResult.match(h.queries.notes, {
        onInitial: () => h.p.class("tr-note").attr("role", "status").children(Spinner(h), "Opening your notes…"),
        // Notes could not be read. Said here; the dream above goes on as it was.
        onFailure: () => h.div.class("tr-stack").children(
          h.p.class("tr-note").attr("role", "alert").children("Couldn't open your notes for this dream."),
          Button(h, { variant: "tonal", size: "sm", onPress: Message.ClickedRetryLoad() }).children("Try again")
        ),
        onSuccess: ({ value }) => inside(h, model, value)
      }),
      // Removal asks first. Cancel keeps the note as it is.
      Sheet(h, {
        open: model.removeOpen !== null,
        title: "Remove this note?",
        description: "Remove just this note? The dream stays as it is.",
        onRequestClose: () => Message.CancelledRemove(),
        children: [
          h.div.class("composer-actions").children(
            Button(h, { variant: "tonal", class: "mn-wide", onPress: Message.CancelledRemove() }).children("Cancel"),
            Button(h, { variant: "danger", class: "mn-wide", onPress: Message.ConfirmedRemove() }).children("Remove")
          )
        ]
      })
    )
  }
}).pipe(Component.provide(Layer.mergeAll(ListDreamNotes.layer, WriteNote.layer, RemoveNote.layer, ResolveNote.layer)))
