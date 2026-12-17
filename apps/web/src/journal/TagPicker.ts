import { Feather } from "lucide"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Sheet, TextField, TagGroup } from "../../../../packages/ui/src/index.ts"
import { normalizeTags } from "../domain/Dream.ts"
import { kindLabel, searchCatalogue, TagKind } from "../domain/Tags.ts"

export const TagPickerEvents = UiSchema.TaggedEnum({
  Toggled: { value: Schema.Array(Schema.String) }
})

const TagPickerMessage = UiSchema.TaggedEnum({
  ToggledPins: { value: Schema.Array(Schema.String) },
  ToggledCatalogue: { value: Schema.Array(Schema.String) },
  RequestedMore: {},
  RequestedCloseSheet: {},
  ClickedDone: {},
  ChangedSearch: { search: Schema.String },
  ChangedDraft: { name: Schema.String },
  SubmittedDraftForm: {}
})

/**
 * The selected tags as chips, with the pins first and a sheet for the rest
 * of the catalogue. The selection is the caller's; this only reports it.
 */
export const TagPicker = Html.component({
  name: "TagPicker",
  props: Schema.Struct({
    selected: Schema.Array(Schema.String),
    pins: Schema.Array(Schema.String),
    label: Schema.String
  }),
  model: Schema.Struct({ open: Schema.Boolean, search: Schema.String, draft: Schema.String }),
  message: TagPickerMessage,
  events: TagPickerEvents,
  restore: (model) => ({ ...model, open: false })
}).make({
  init: () => ({ open: false, search: "", draft: "" }),
  update: {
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
      const next = $.props.selected.includes(tag) ? $.props.selected : [...$.props.selected, tag]
      return $.evolve({ draft: "" }).emit(TagPickerEvents.Toggled({ value: normalizeTags(next) }))
    }
  },
  view: (h, model) => {
    const shown = normalizeTags([...h.props.pins, ...h.props.selected])
    const kinds: ReadonlyArray<TagKind> = ["feeling", "person", "place", "symbol"]
    const draft = model.draft.trim()
    return h.div.class("tag-row").children(
      TagGroup(h, {
        key: "pins",
        value: h.props.selected,
        items: shown,
        label: h.props.label,
        onToggle: (value) => TagPickerMessage.ToggledPins({ value })
      }),
      Button(h, {
        variant: "quiet",
        size: "sm",
        onPress: TagPickerMessage.RequestedMore()
      }).children(Icon(h, Feather), "More tags"),
      Sheet(h, {
        open: model.open,
        title: "Add a tag",
        description: "People, places and symbols, or one of your own.",
        onRequestClose: () => TagPickerMessage.RequestedCloseSheet(),
        children: [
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
            kinds.map((kind) => {
              const tags = searchCatalogue(kind, model.search)
              return tags.length === 0
                ? null
                : h.div.children(
                    h.h3.class("catalogue-kind").children(kindLabel(kind)),
                    TagGroup(h, {
                      key: kind,
                      value: h.props.selected,
                      items: tags.map((tag) => tag.name),
                      label: kindLabel(kind),
                      onToggle: (value) => TagPickerMessage.ToggledCatalogue({ value })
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
