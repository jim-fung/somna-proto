import { AsyncResult } from "effect/reactivity"
import { ListDreams } from "./Queries.ts"
import { tagView } from "../tags/Catalogue.ts"
import { ListTraining } from "../trainer/Data.ts"
import { Feather } from "lucide"
import { Schema, Stream } from "effect"
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Sheet, TextField, TagGroup } from "../../../../packages/ui/src/index.ts"
import { normalizeTags } from "../domain/Dream.ts"
import { kindLabel, searchCatalogue, TagKind } from "../domain/Tags.ts"

export const TagPickerEvents = UiSchema.TaggedEnum({
  Stop: {},
  Toggled: { value: Schema.Array(Schema.String) }
})

const TagPickerMessage = UiSchema.TaggedEnum({
  Stop: {},
  ToggledPins: { value: Schema.Array(Schema.String) },
  ToggledCatalogue: { value: Schema.Array(Schema.String) },
  RequestedMore: {},
  RequestedCloseSheet: {},
  ClickedDone: {},
  ChangedSearch: { search: Schema.String },
  ChangedDraft: { name: Schema.String },
  SubmittedDraftForm: {},
  /** A new take began: keep the pins as they are right now until it ends. */
  TakeBegan: {}
})

/**
 * The selected tags as chips, with the pins first and a sheet for the rest
 * of the catalogue. The selection is the caller's; this only reports it.
 * Given a `take`, the pins and their order hold still until the take ends.
 */
export const TagPicker = Html.component({
  name: "TagPicker",
  props: Schema.Struct({
    ownerId: Schema.String,
    selected: Schema.Array(Schema.String),
    pins: Schema.Array(Schema.String),
    recording: Schema.optionalKey(Schema.Boolean),
    label: Schema.String,
    /** An opaque id for the current take. While set, the pins and their order stay as they were when the take began. */
    take: Schema.optionalKey(Schema.String)
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    search: Schema.String,
    draft: Schema.String,
    /** The pins a take began with. A change that arrives during it waits for the next take. */
    take: Schema.NullOr(Schema.Struct({ id: Schema.String, pins: Schema.Array(Schema.String) }))
  }),
  message: TagPickerMessage,
  events: TagPickerEvents,
  queries: {
    tags: { query: ListTraining, args: ({ props }) => ({ ownerId: props.ownerId, attempt: 0 }) },
    dreams: { query: ListDreams, args: ({ props, model }) => model.open ? { ownerId: props.ownerId, attempt: 0 } : undefined }
  },
  restore: (model) => ({ ...model, open: false })
}).make({
  init: () => ({ open: false, search: "", draft: "", take: null }),
  update: {
    Stop: ($) => $.evolve({ open: false }).emit(TagPickerEvents.Stop()),
    ToggledPins: ($, { value }) => $.emit(TagPickerEvents.Toggled({ value })),
    ToggledCatalogue: ($, { value }) => $.emit(TagPickerEvents.Toggled({ value })),
    RequestedMore: ($) => $.evolve({ open: true, search: "", draft: "" }),
    RequestedCloseSheet: ($) => $.evolve({ open: false }),
    ClickedDone: ($) => $.evolve({ open: false }),
    ChangedSearch: ($, { search }) => $.evolve({ search }),
    ChangedDraft: ($, { name }) => $.evolve({ draft: name }),
    // A tag of the person's own joins the selection as typed.
    SubmittedDraftForm: ($) => {
      const tag = $.model.draft.trim()
      if (tag === "") return $.model
      const view = tagView(AsyncResult.isSuccess($.queries.tags) ? $.queries.tags.value : [], [])
      const next = view.keys([...$.props.selected, tag])
      return $.evolve({ draft: "" }).emit(TagPickerEvents.Toggled({ value: normalizeTags(next) }))
    },
    // Pins and catalogue order are read once, here, so nothing that changes
    // during the take can move a chip under a finger.
    TakeBegan: ($) => {
      const take = $.props.take
      if (take === undefined || $.model.take?.id === take) return $.model
      const { tags, dreams } = $.queries
      const view = tagView(AsyncResult.isSuccess(tags) ? tags.value : [], AsyncResult.isSuccess(dreams) ? dreams.value : [])
      return $.evolve({ take: { id: take, pins: [...(view.pins ?? view.options($.props.pins))] } })
    }
  },
  subscriptions: ({ props }) => [
    Subscription.make("take", props.take ?? "", () => Stream.make(TagPickerMessage.TakeBegan()))
  ],
  view: (h, model) => {
    const { tags, dreams } = h.queries
    const view = tagView(AsyncResult.isSuccess(tags) ? tags.value : [], AsyncResult.isSuccess(dreams) ? dreams.value : [])
    const take = h.props.take
    // Mid-take, the pins are the ones the take began with; a tag chosen since follows them.
    const frozen = take !== undefined && model.take !== null && model.take.id === take ? model.take.pins : null
    const selected = view.labels(h.props.selected).map(label =>
      frozen?.find(pin => view.labels([pin])[0] === label) ?? label)
    const shown = normalizeTags([...(frozen ?? view.pins ?? view.options(h.props.pins)), ...selected])
    const match = (tag: string) => tag.toLocaleLowerCase().includes(model.search.trim().toLocaleLowerCase())
    const own = view.custom.filter(match)
    const kinds: ReadonlyArray<TagKind> = ["feeling", "person", "place", "symbol"]
    const draft = model.draft.trim()
    return h.div.class("tag-row").children(
      TagGroup(h, {
        key: "pins",
        value: selected,
        items: shown,
        label: h.props.label,
        onToggle: (value) => TagPickerMessage.ToggledPins({ value: view.keys(value) })
      }),
      Button(h, {
        variant: "quiet",
        size: "sm",
        onPress: TagPickerMessage.RequestedMore()
      }).children(Icon(h, Feather), "More tags"),
      Sheet(h, {
        open: model.open,
        title: "Add a tag",
        description: h.props.recording ? undefined : "People, places and symbols, or one of your own.",
        onRequestClose: () => TagPickerMessage.RequestedCloseSheet(),
        children: [
          h.props.recording && Button(h, { variant: "primary", class: "mn-wide live-stop", onPress: TagPickerMessage.Stop() })
            .children("Stop recording"),
          TextField(h, {
            key: "search",
            label: "Find a tag",
            value: model.search,
            error: null,
            type: "search",
            placeholder: "Ocean, my sister, flying…",
            autocomplete: "off",
            autocapitalize: "none",
            spellcheck: false,
            onUpdate: (search) => TagPickerMessage.ChangedSearch({ search })
          }),
          h.div.class("tag-catalogue").children(
            own.length > 0 && h.div.children(
              h.h3.class("catalogue-kind").children("Your tags"),
              TagGroup(h, { key: "custom", value: selected, items: own, label: "Your tags",
                onToggle: value => TagPickerMessage.ToggledCatalogue({ value: view.keys(value) }) })
            ),
            kinds.map((kind) => {
              const tags = view.options(searchCatalogue(kind, "").map(t => t.name)).filter(match)
              return tags.length === 0
                ? null
                : h.div.children(
                    h.h3.class("catalogue-kind").children(kindLabel(kind)),
                    TagGroup(h, {
                      key: kind,
                      value: selected,
                      items: tags,
                      label: kindLabel(kind),
                      onToggle: (value) => TagPickerMessage.ToggledCatalogue({ value: view.keys(value) })
                    })
                  )
            })
          ),
          h.form.class("tag-custom").on("submit", TagPickerMessage.SubmittedDraftForm()).children(
            TextField(h, {
              key: "draft",
              label: "Or type a new tag",
              value: model.draft,
              error: null,
              name: "new-tag",
              placeholder: "A name of your own",
              autocomplete: "off",
              maxlength: 40,
              onUpdate: (name) => TagPickerMessage.ChangedDraft({ name })
            }),
            Button(h, { type: "submit", disabled: draft === "" }).children("Add")
          ),
          Button(h, { variant: "primary", size: "lg", class: "mn-wide", onPress: TagPickerMessage.ClickedDone() }).children("Done")
        ]
      })
    )
  }
})

/** A read-only tag as it appears under an entry. */
export const TagChips = <M>(h: Html.H<M>, tags: ReadonlyArray<string>, href?: ((tag: string) => string) | undefined) =>
  h.div.class("entry-tags").children(
    tags.map((tag) =>
      href === undefined
        ? h.span.class("mn-tag").children(tag)
        : h.a.class("mn-tag").attr("href", href(tag)).children(tag)
    )
  )
