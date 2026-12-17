/**
 * The person's own tag catalogue, kept in the trainer collection.
 *
 * One item of kind `tags` with the id `tag-library` holds the whole catalogue,
 * so it follows the account between devices and never lands in the shared
 * Settings. Dreams are not touched by it: they keep their tags as typed. This
 * module only decides what a stored tag should be called today.
 *
 * Rules of the catalogue:
 * - A tag's key is the name it was first given. It never changes.
 * - A renamed tag keeps its key, gets a new label and remembers former names,
 *   so an entry saved under an old name still shows the current one.
 * - A merged tag points at the tag it joined. Chains are followed, so joining
 *   B into A after A was joined into C still resolves to C.
 * - A removed tag is retired: it leaves the picker but stays on the dreams
 *   that carry it.
 * - Built-in tags need no entry until they are changed.
 */
import type { Dream } from "../domain/Dream.ts"
import { catalogue } from "../domain/Tags.ts"
import type { TrainingItem, TrainingRecord } from "../../../../packages/domain/src/training.ts"

export const LIBRARY_ID = "tag-library"


/** Limits of the stored item: at most 128 entries of 240 characters each. One entry holds the pins. */
export const MAX_ENTRIES = 128
export const MAX_ENTRY_LENGTH = 240
export const MAX_LABEL = 40
export const MAX_PINS = 4

/** One tag of the person's, or the change made to a built-in one. */
export interface TagEntry {
  /** The name the tag was first given. Never changes. */
  readonly key: string
  /** What the tag is called now. */
  readonly label: string
  /** Earlier names, most recent first. Entries saved under them resolve to this tag. */
  readonly former: ReadonlyArray<string>
  /** Removed from the picker. Dreams keep it. */
  readonly retired: boolean
  /** The key of the tag this one was merged into. */
  readonly merged: string | null
}

export interface Library {
  /** In the order the tags were added. */
  readonly tags: ReadonlyArray<TagEntry>
  /** Keys in pin order, or null while the person has saved no pins. */
  readonly pins: ReadonlyArray<string> | null
}

export const emptyLibrary: Library = { tags: [], pins: null }

const builtIns: ReadonlyArray<string> = catalogue.map((tag) => tag.name)
const builtIn = new Set<string>(builtIns)

/** The one item holding the catalogue, as last saved. A conflicted or cleared one is reported separately. */
export const libraryRecord = (
  records: ReadonlyArray<TrainingRecord>,
): { readonly record: TrainingRecord | undefined; readonly conflict: boolean; readonly cleared: boolean } => {
  const record = records.find((entry) => entry.item.id === LIBRARY_ID && entry.item.kind === "tags")
  return {
    record,
    conflict: record !== undefined && record.conflict !== undefined,
    cleared: record !== undefined && record.item.deleted === true,
  }
}

// ---- Reading and writing the item -------------------------------------------------------------


/** The catalogue as saved in the item's values. Anything unreadable is skipped rather than guessed at. */
export const decodeLibrary = (item: TrainingItem | undefined): Library => {
  let tags: Array<TagEntry> = []
  let pins: ReadonlyArray<string> | null = null
  for (const raw of item?.values ?? []) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (typeof parsed !== "object" || parsed === null) continue
    const value = parsed as Record<string, unknown>
    if ("pins" in value) {
      pins = Array.isArray(value.pins) ? value.pins.filter((pin): pin is string => typeof pin === "string") : null
      continue
    }
    const stored = value
    if (typeof stored.k !== "string" || stored.k === "" || typeof stored.l !== "string" || stored.l === "") continue
    tags.push({
      key: stored.k,
      label: stored.l,
      former: Array.isArray(stored.a) ? stored.a.filter((name): name is string => typeof name === "string") : [],
      retired: stored.r === true,
      merged: typeof stored.m === "string" && stored.m !== "" ? stored.m : null,
    })
  }
  return { tags, pins }
}

/** The values to store: one JSON string per tag, then one for the pins. The editor rejects overlong changes without dropping aliases. */
export const encodeLibrary = (library: Library): ReadonlyArray<string> => {
  const values: Array<string> = library.tags.map((tag) => {
    const former = tag.former
    const text = () =>
      JSON.stringify({ k: tag.key, l: tag.label, a: former, ...(tag.retired ? { r: true } : {}), ...(tag.merged === null ? {} : { m: tag.merged }) })
    return text()
  })
  if (library.pins !== null) values.push(JSON.stringify({ pins: [...library.pins] }))
  return values
}

/** The item that saves the catalogue. `at` keeps the time the catalogue was first created. */
export const libraryItem = (library: Library, now: number, createdAt?: number | undefined): TrainingItem => ({
  id: LIBRARY_ID,
  kind: "tags",
  at: createdAt ?? now,
  updatedAt: now,
  values: [...encodeLibrary(library)],
})

// ---- Resolving names -------------------------------------------------------------------------

/** Everything needed to say what a stored tag is called now. */
export interface Resolver {
  /** The current label for a tag as stored on a dream: key, old name or merged tag all give the same answer. */
  readonly labelFor: (name: string) => string
  /** False for a retired or merged tag: it must not be offered again. */
  readonly isLive: (name: string) => boolean
  /** The key behind a name, when the catalogue knows one. Built-ins are their own key. */
  readonly keyFor: (name: string) => string | null
  /** How many dreams carry the tag, under any of its names. */
  readonly dreamCount: (key: string) => number
  /** The tag an entry really is: itself, or what it was merged into. Null when the chain leads nowhere. */
  readonly final: (key: string) => string | null
}

export const resolverOf = (library: Library, dreams: ReadonlyArray<Dream>): Resolver => {
  const byKey = new Map<string, TagEntry>()
  // A name is claimed by the first tag that had it, so a key is never shadowed by a later label.
  const byName = new Map<string, TagEntry>()
  for (const tag of library.tags) {
    if (byKey.has(tag.key)) continue
    byKey.set(tag.key, tag)
    for (const name of [tag.key, tag.label, ...tag.former]) if (!byName.has(name)) byName.set(name, tag)
  }

  const final = (key: string): string | null => {
    let current = byKey.get(key)
    if (current === undefined) return builtIn.has(key) ? key : null
    for (let steps = 0; current.merged !== null; steps++) {
      if (steps > library.tags.length) return null
      const next = byKey.get(current.merged)
      current = next ?? { key: current.merged, label: current.merged, former: [], retired: false, merged: null }
    }
    return current.key
  }

  const entryFor = (key: string): TagEntry => byKey.get(key) ?? { key, label: key, former: [], retired: false, merged: null }

  const labelFor = (name: string): string => {
    const tag = byName.get(name)
    if (tag === undefined) return name
    const end = final(tag.key)
    return end === null ? tag.label : entryFor(end).label
  }

  const liveKey = (name: string): string | null => {
    const tag = byName.get(name)
    const end = tag === undefined ? name : final(tag.key)
    if (end === null) return builtIn.has(name) ? name : null
    const last = entryFor(end)
    return last.retired ? null : end
  }

  // Which dreams carry which tag, counted once per dream whatever name it was saved under.
  const counts = new Map<string, number>()
  for (const dream of dreams) {
    const seen = new Set<string>()
    for (const raw of dream.tags) {
      const tag = byName.get(raw)
      const key = tag === undefined ? raw : final(tag.key) ?? raw
      if (seen.has(key)) continue
      seen.add(key)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }

  return {
    labelFor,
    isLive: (name) => liveKey(name) !== null,
    keyFor: (name) => {
      const tag = byName.get(name)
      return tag !== undefined ? tag.key : builtIn.has(name) ? name : null
    },
    dreamCount: (key) => counts.get(key) ?? 0,
    final,
  }
}

export interface TagView {
  /** The pinned tags by their current names, or null while the person has saved no pins. */
  readonly pins: ReadonlyArray<string> | null
  /** The person's own tags that can still be used, in the order they were added, then those met in dreams. */
  readonly custom: ReadonlyArray<string>
  /** The current names of stored tags, each once. A removed tag keeps its name. */
  readonly keys: (tags: readonly string[]) => string[]
  readonly labels: (tags: ReadonlyArray<string>) => ReadonlyArray<string>
  /** The stored tags that can still be used, by their current names, each once. */
  readonly options: (tags: ReadonlyArray<string>) => ReadonlyArray<string>
}

const once = (names: ReadonlyArray<string>): ReadonlyArray<string> => {
  const seen = new Set<string>()
  const out: Array<string> = []
  for (const name of names) {
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/** A tag that can still be picked: not retired, and not merged into another. */
const isLiveEntry = (entry: TagEntry, resolver: Resolver): boolean => {
  if (entry.merged !== null) return false
  return !entry.retired && resolver.final(entry.key) !== null
}

/**
 * How stored tags should be shown and offered, from the catalogue and the
 * dreams as they are now. Pure: the caller decides what to do with it.
 */
export const tagView = (records: ReadonlyArray<TrainingRecord>, dreams: ReadonlyArray<Dream>): TagView => {
  const saved = libraryRecord(records)
  // A catalogue in conflict is not applied until the person has resolved it.
  const library = saved.conflict || saved.cleared ? emptyLibrary : decodeLibrary(saved.record?.item)
  const resolver = resolverOf(library, dreams)

  const custom: Array<string> = []
  const known = new Set<string>()
  const add = (label: string) => {
    if (builtIn.has(label) || known.has(label)) return
    known.add(label)
    custom.push(label)
  }
  for (const entry of library.tags) {
    if (isLiveEntry(entry, resolver) && !builtIn.has(entry.key)) add(entry.label)
  }
  for (const dream of dreams) {
    for (const raw of dream.tags) {
      if (resolver.isLive(raw)) add(resolver.labelFor(raw))
    }
  }

  const pins = library.pins === null
    ? null
    : once(library.pins.map((key) => resolver.labelFor(key))).slice(0, MAX_PINS)

  return {
    pins,
    custom,
    keys: tags => Array.from(new Set(tags.map(label => {
      const key = resolver.keyFor(label)
      return key ? resolver.final(key) ?? key : label
    }))),
    labels: (tags) => once(tags.map(resolver.labelFor)),
    options: (tags) => once(tags.filter(resolver.isLive).map(resolver.labelFor)),
  }
}

// ---- Changing the catalogue -------------------------------------------------------------------

/** A trimmed name as it may be saved: null when it is blank, too long, or not a single line. */
export const cleanName = (name: string): string | null => {
  const trimmed = name.trim().replace(/\s+/g, " ")
  if (trimmed === "" || trimmed.length > MAX_LABEL || /[\u0000-\u001f]/.test(trimmed)) return null
  return trimmed
}

/** Whether a new tag can be added: room for it and for the pins. */
export const hasRoom = (library: Library): boolean => library.tags.length < MAX_ENTRIES - 1

/** Adds a tag. Refused when the name is taken, by a built-in or by any name a tag already has. */
export const createTag = (library: Library, name: string): { readonly library: Library; readonly error: string } => {
  const clean = cleanName(name)
  if (clean === null) return { library, error: `Give the tag a name of at most ${MAX_LABEL} characters.` }
  if (builtIn.has(clean)) return { library, error: "That is already a built-in tag." }
  const resolver = resolverOf(library, [])
  if (resolver.keyFor(clean) !== null) return { library, error: "A tag with that name already exists." }
  if (!hasRoom(library)) return { library, error: "This catalogue has reached its limit. You can still tag dreams directly." }
  return {
    library: { ...library, tags: [...library.tags, { key: clean, label: clean, former: [], retired: false, merged: null }] },
    error: "",
  }
}

/** The entry behind a key, or the built-in as it stands when there is none yet. */
const entryOrBuiltIn = (library: Library, key: string): TagEntry | null => {
  const existing = library.tags.find((tag) => tag.key === key)
  if (existing !== undefined) return existing
  return builtIn.has(key) ? { key, label: key, former: [], retired: false, merged: null } : null
}

const replace = (library: Library, key: string, change: (entry: TagEntry) => TagEntry): Library => {
  const existing = library.tags.some((tag) => tag.key === key)
  const tags = existing
    ? library.tags.map((tag) => (tag.key === key ? change(tag) : tag))
    : [...library.tags, change(entryOrBuiltIn(library, key) as TagEntry)]
  return { ...library, tags }
}

/** The key of a live tag as the person names it now, or an error saying why not. */
const liveKeyNamed = (library: Library, name: string, besides: string | null): { readonly key: string; readonly error: string } => {
  const clean = cleanName(name)
  if (clean === null) return { key: "", error: `Use a name of at most ${MAX_LABEL} characters.` }
  const resolver = resolverOf(library, [])
  const key = resolver.keyFor(clean)
  if (key === null) return { key: "", error: "There is no tag with that name." }
  if (key === besides) return { key: "", error: "Choose a different tag." }
  const end = resolver.final(key)
  if (end === null || !resolver.isLive(clean)) return { key: "", error: "That tag can no longer be used. Choose another." }
  return { key, error: "" }
}

/** Gives a tag a new name. Its key and every dream saved under an earlier name stay attached to it. */
export const renameTag = (library: Library, key: string, name: string): { readonly library: Library; readonly error: string } => {
  const entry = entryOrBuiltIn(library, key)
  if (entry === null) return { library, error: "That tag no longer exists." }
  const clean = cleanName(name)
  if (clean === null) return { library, error: `Use a name of at most ${MAX_LABEL} characters.` }
  if (clean === entry.label) return { library, error: "That is already its name." }
  if (builtIn.has(clean) && key !== clean) return { library, error: "That is already a built-in tag." }
  const taken = resolverOf(library, []).keyFor(clean)
  if (taken !== null && taken !== key) return { library, error: "Another tag already has that name." }
  const former = Array.from(new Set([entry.label, ...entry.former])).filter(label => label !== key && label !== clean)
  return {
    library: replace(library, key, (tag) => ({ ...tag, label: clean, former })),
    error: "",
  }
}

/** Takes a tag out of the picker. Dreams keep it, under its current name. */
export const retireTag = (library: Library, key: string): Library => ({
  ...replace(library, key, (tag) => ({ ...tag, retired: true })),
  pins: library.pins === null ? null : library.pins.filter((pin) => pin !== key),
})

/** Brings a removed tag back to the picker. */
export const restoreTag = (library: Library, key: string): Library => replace(library, key, (tag) => ({ ...tag, retired: false }))

/** Joins one tag into another. Anything saved under it, under any of its names, now shows the other tag. */
export const mergeTag = (library: Library, sourceKey: string, targetName: string): { readonly library: Library; readonly error: string } => {
  const source = entryOrBuiltIn(library, sourceKey)
  if (source === null || source.merged !== null) return { library, error: "That tag was already joined into another." }
  const { key: target, error } = liveKeyNamed(library, targetName, sourceKey)
  if (error !== "") return { library, error }
  return {
    library: {
      ...replace(library, sourceKey, (tag) => ({ ...tag, merged: target })),
      pins: library.pins === null ? null : library.pins.filter((pin) => pin !== sourceKey),
    },
    error: "",
  }
}

/**
 * Pins or unpins a tag by the name it goes by now. At most four pins.
 * Until the person saves pins here, they start from the pins this phone
 * already uses, so the first change here keeps the ones they set in Settings.
 */
export const togglePin = (
  library: Library,
  name: string,
  pinsInUse: ReadonlyArray<string>,
): { readonly library: Library; readonly error: string } => {
  const { key, error } = liveKeyNamed(library, name, null)
  if (error !== "") return { library, error }
  const resolver = resolverOf(library, [])
  const start = library.pins ?? pinsInUse.map((pin) => resolver.keyFor(pin) ?? pin).filter((pin) => resolver.isLive(pin))
  const pinned = start.includes(key)
  if (!pinned && start.length >= MAX_PINS) return { library, error: `Four tags are already pinned. Unpin one first.` }
  const pins = pinned ? start.filter((pin) => pin !== key) : [...start, key]
  return { library: { ...library, pins: pins.length === 0 ? [] : pins }, error: "" }
}
