import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, TextField } from "../../../../packages/ui/src/index.ts"
import { TrainingItem } from "../../../../packages/domain/src/training.ts"
import { catalogue } from "../domain/Tags.ts"
import { ListDreams } from "../journal/Status.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { ListTraining, ReadClock, SaveTraining } from "../trainer/Data.ts"
import {
  cleanName, createTag, decodeLibrary, libraryItem, libraryRecord, MAX_ENTRIES, MAX_ENTRY_LENGTH,
  mergeTag, renameTag, resolverOf, restoreTag, retireTag, tagView, togglePin, type Library
} from "./Catalogue.ts"

const Change = Schema.Literals(["create", "rename", "pin", "merge", "retire", "restore"])
const Message = UiSchema.TaggedEnum({
  Choose: { key: Schema.String }, Name: { name: Schema.String }, Target: { label: Schema.String },
  Change: { action: Change }, Prepare: { action: Change, at: Schema.Number },
  Confirm: {}, Cancel: {}, Resolve: { item: TrainingItem }, Saved: {}, Failed: {}
})
const initial = { key: "", name: "", target: "", proposal: null, basis: 0, affected: [] as readonly string[], preview: "", status: "", busy: false }
const changed = { ...initial, status: "Your tags or the affected dreams changed. Review them again." }
const describe = (item: TrainingItem) => {
  const data = decodeLibrary(item)
  return [data.pins ? "Pins · " + data.pins.join(", ") : "Default pins",
    ...data.tags.map(t => [t.label, t.merged && "→ " + t.merged, t.retired && "(removed)"].filter(Boolean).join(" "))].join(" · ")
}
const builtins = catalogue.map(t => t.name)
// Only suggest similar spellings. Distinct names keep distinct keys until an explicit merge.
const folded = (name: string) => name.normalize("NFC").toLowerCase()

export const TagLibrary = Html.component({
  name: "TagLibrary",
  props: Schema.Struct({ ownerId: Schema.String }),
  model: Schema.Struct({ key: Schema.String, name: Schema.String, target: Schema.String,
    proposal: Schema.NullOr(TrainingItem), basis: Schema.Number, affected: Schema.Array(Schema.String),
    preview: Schema.String, status: Schema.String, busy: Schema.Boolean }),
  message: Message, restore: false,
  reads: { preferences: PreferencesProvider },
  queries: {
    tags: { query: ListTraining, args: ({ props }) => ({ ownerId: props.ownerId, attempt: 0 }) },
    dreams: { query: ListDreams, args: ({ props }) => ({ ownerId: props.ownerId, attempt: 0 }) }
  }
}).make({
  init: () => initial,
  update: {
    Choose: ($, { key }) => ({ ...initial, key }),
    Name: ($, { name }) => $.evolve({ name, status: "" }),
    Target: ($, { label }) => $.evolve({ target: label, status: "" }),
    Change: ($, { action }) => $.model.busy ? $.model : $.run(
      ReadClock.make().pipe(Command.map(at => Message.Prepare({ action, at })))
    ),
    Prepare: ($, { action, at }) => {
      const { tags, dreams } = $.queries
      if ($.model.busy || !AsyncResult.isSuccess(tags) || !AsyncResult.isSuccess(dreams)) return $.model
      const { key, name, target } = $.model
      const saved = libraryRecord(tags.value)
      if (saved.conflict) return $.model
      let data = decodeLibrary(saved.record?.item)
      const resolver = resolverOf(data, dreams.value)
      if (key && action !== "restore" && !resolver.isLive(key)) return changed
      const label = resolver.labelFor(key)
      // A tag typed on a dream is promoted to the catalogue only when managed.
      for (const raw of action === "merge" ? [key, target] : [key]) if (raw && !resolver.keyFor(raw)) {
        const added = createTag(data, raw)
        if (added.error) return $.evolve({ status: added.error })
        data = added.library
      }
      const pins = $.reads.preferences.prefs.pins
      const clean = cleanName(name)
      if ((action === "create" || action === "rename") && clean && resolver.keyFor(clean) === null && resolver.dreamCount(clean) > 0)
        return $.evolve({ status: "Already used on a dream. Select this tag or merge into it." })
      const change = (): { library: Library, error: string } => {
        switch (action) {
          case "create": return createTag(data, name)
          case "rename": return renameTag(data, key, name)
          case "pin": return togglePin(data, label, pins)
          case "merge": return mergeTag(data, key, target)
          case "retire": return { library: retireTag(data, key), error: "" }
          case "restore": return { library: restoreTag(data, key), error: "" }
        }
      }
      const result = change()
      if (result.error) return $.evolve({ status: result.error })
      const item = libraryItem(result.library, at, saved.record?.item.at)
      if ((item.values?.length ?? 0) > MAX_ENTRIES || item.values?.some(v => v.length > MAX_ENTRY_LENGTH))
        return $.evolve({ status: "That change would exceed the catalogue limit. Your existing tags are unchanged." })
      const affected = action === "merge" || action === "rename" || action === "retire" ? resolver.dreamIds(key) : []
      const impact = affected.length + (affected.length === 1 ? " dream" : " dreams")
      const preview = action === "merge" ? "Merge “" + label + "” into “" + resolver.labelFor(target) + "” on " + impact +
        "? Dreams with both will count once. This merge cannot be undone." :
        action === "retire" ? "Remove “" + label + "” from the picker? Its name stays on " + impact + "." :
        action === "rename" ? "Rename “" + label + "” to “" + clean + "” on " + impact + "?" : ""
      if (preview) return $.evolve({ proposal: item, basis: saved.record?.item.updatedAt ?? 0, affected, preview, status: "" })
      return $.evolve({ busy: true }).run(SaveTraining.make({ ownerId: $.props.ownerId, items: [item], resolve: false }))
    },
    Confirm: ($) => {
      const { tags, dreams } = $.queries
      if ($.model.busy || !$.model.proposal || !AsyncResult.isSuccess(tags) || !AsyncResult.isSuccess(dreams)) return $.model
      const saved = libraryRecord(tags.value)
      if (saved.conflict || (saved.record?.item.updatedAt ?? 0) !== $.model.basis) return changed
      // Sync can swap which dreams carry a tag without changing the count.
      const { key, affected } = $.model
      const resolver = resolverOf(decodeLibrary(saved.record?.item), dreams.value)
      const current = new Set(resolver.dreamIds(key))
      if (current.size !== affected.length || affected.some(id => !current.has(id))) return changed
      const proposed = decodeLibrary($.model.proposal).tags.find(tag => tag.key === key)
      if (proposed && proposed.label !== resolver.labelFor(key) && resolver.keyFor(proposed.label) === null &&
        resolver.dreamCount(proposed.label) > 0) return changed
      return $.evolve({ busy: true }).run(SaveTraining.make({ ownerId: $.props.ownerId, items: [$.model.proposal], resolve: false }))
    },
    Cancel: () => initial,
    Resolve: ($, { item }) => $.model.busy ? $.model : $.evolve({ busy: true }).run(SaveTraining.make({
      ownerId: $.props.ownerId, resolve: true, revise: true, items: [item]
    })),
    Saved: () => ({ ...initial, status: "Saved on this device." }),
    Failed: ($) => $.evolve({ busy: false, status: "Couldn’t save. Please try again." })
  },
  view: (h, m) => {
    const { dreams, tags } = h.queries
    if (!AsyncResult.isSuccess(tags) || !AsyncResult.isSuccess(dreams)) return h.p.class("settings-help").children(
      AsyncResult.isFailure(tags) || AsyncResult.isFailure(dreams) ? "Tag library unavailable." : "Opening tags…")
    const { record } = libraryRecord(tags.value)
    const data = decodeLibrary(record?.item)
    const view = tagView(tags.value, dreams.value)
    const resolver = resolverOf(data, dreams.value)
    const options = view.options([...builtins, ...view.custom]).slice().sort((a,b) => a.localeCompare(b))
    const pins = view.pins ?? view.options(h.reads.preferences.prefs.pins)
    const selected = resolver.labelFor(m.key)
    const retired = data.tags.filter(t => t.retired && !t.merged)
    const spelling = cleanName(m.name)
    const similar = spelling && options.find(label => label !== selected && label !== spelling && folded(label) === folded(spelling))
    const suggestion = similar && h.p.class("settings-help").children("You have a similar tag, “" + similar + "”. These spellings will stay separate.")
    const name = (label: string) => TextField(h, { key: "tag-name", label, value: m.name, error: null, maxlength: 40,
      onUpdate: name => Message.Name({ name }), disabled: m.busy })
    const control = (label: string, action: Extract<typeof Message.Type,{ _tag:"Change" }>["action"], disabled = false) =>
      Button(h, { size: "sm", disabled: m.busy || disabled, onPress: Message.Change({ action }) }).children(label)
    const cancel = Button(h, { variant: "ghost", size: "sm", disabled: m.busy, onPress: Message.Cancel() }).children("Cancel")
    return h.section.class("settings-group tr-stack").children(
      h.h2.class("settings-title").children("Tags and pins"),
      h.p.class("settings-help").children("Pin up to four tags for quick capture on your devices."),
      h.div.class("tr-actions").children(pins.length ? pins.map(label => Button(h, { variant: "tonal", size: "sm", disabled: m.busy,
        onPress: Message.Choose({ key: resolver.keyFor(label) ?? label }) }).children(label)) : "No pinned tags"),
      m.status && h.p.class("settings-help").attr("role","status").children(m.status),
      record?.conflict ? h.div.class("tr-card").children(
        h.h3.children("Two versions of your tag library"),
        [record.item, record.conflict].map((item,i) => h.div.class("tr-entry").children(h.p.children(describe(item)),
          Button(h, { size: "sm", disabled: m.busy, onPress: Message.Resolve({ item }) }).children(i ? "Keep second version" : "Keep first version")))
      ) : m.proposal ? h.div.class("tr-card").children(
        h.p.children(m.preview), h.div.class("tr-actions").children(cancel,
          Button(h, { size:"sm", variant:"primary", disabled: m.busy || tags.waiting || dreams.waiting, onPress: Message.Confirm() }).children("Confirm change"))
      ) : h.div.class("tr-stack").children(
        h.label.class("mn-field").children(h.span.class("mn-label").children("Manage tag"),
          h.select.class("mn-input").attrs({ value: m.key, disabled: m.busy ? "" : undefined }).on("change", ({value}) => Message.Choose({ key: value })).children(
            h.option.attr("value","").selected(!m.key).children("Choose a tag or add one"),
            options.map(label => h.option.attr("value",resolver.keyFor(label) ?? label).selected(selected === label).children(label)),
            retired.map(t => h.option.attr("value",t.key).selected(m.key === t.key).children(t.label + " (removed)"))
          )),
        !m.key ? h.details.children(h.summary.children("Create a reusable tag"),
          name("Tag name"), suggestion, control("Create tag","create",!m.name.trim())) :
        retired.some(t => t.key === m.key) ? control("Restore to picker","restore") :
        h.div.class("tr-stack").children(
          h.div.class("tr-actions").children(control(pins.includes(selected) ? "Unpin" : "Pin tag","pin"),control("Remove from picker","retire")),
          name("New name"), suggestion, control("Rename tag","rename",!m.name.trim()),
          h.label.class("mn-field").children(h.span.class("mn-label").children("Merge into"),
            h.select.class("mn-input").attrs({ value: m.target, disabled: m.busy ? "" : undefined }).on("change", ({value}) => Message.Target({label: value})).children(
              h.option.attr("value","").selected(!m.target).children("Choose another tag"),
              options.filter(t => t !== selected).map(t => h.option.attr("value",t).selected(m.target === t).children(t)))),
          h.div.class("tr-actions").children(control("Preview merge","merge",!m.target),cancel)
        )
      )
    )
  }
}).pipe(Component.provide(ReadClock.layer))
