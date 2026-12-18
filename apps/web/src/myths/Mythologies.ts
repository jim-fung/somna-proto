/**
 * World Mythologies on a saved dream: browsing and reading only. Three
 * curated examples are filtered by image and read with their source. It
 * writes nothing, asks nothing about the dream, and puts no dream, owner or
 * note into a link. The passage online opens only when the reader asks.
 *
 * Back from a story keeps the chosen image; Return to dream closes the
 * entry, also keeping it.
 */
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ArrowLeft, ChevronDown, ChevronRight, ExternalLink } from "lucide"
import { Button, Icon } from "../../../../packages/ui/src/index.ts"
import { MOTIFS, Motif, storiesWith, storyWith, StoryId } from "./Catalogue.ts"

const Message = UiSchema.TaggedEnum({
  /** Opens or closes the entry. */
  Toggled: {},
  PickedMotif: { motif: Motif },
  OpenedStory: { story: StoryId },
  /** From a story back to the examples. The chosen image stays. */
  BackToExamples: {},
  /** Closes the entry. The chosen image stays for next time. */
  ReturnedToDream: {}
})
type Message = typeof Message.Type

const Model = Schema.Struct({
  open: Schema.Boolean,
  filter: Motif,
  story: Schema.NullOr(StoryId)
})
type Model = typeof Model.Type

const init = (): Model => ({ open: false, filter: "boat", story: null })

type H = Html.H<Message>

const count = (motif: Motif): number => storiesWith(motif).length

/** The stories under one image. */
const examples = (h: H, motif: Motif) => {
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
          h.small.children(story.sub)
        ),
        h.span.attr("aria-hidden", "true").children("›")
      ))
  )
}

/** One story as a short reading, with its source on request. */
const reading = (h: H, id: StoryId) => {
  const story = storyWith(id)
  if (story === undefined) return h.p.class("tr-note").children("That story isn't in this catalogue.")
  return h.section.class("tr-entry").attr("aria-label", "Short reading").children(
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
    ),
    h.div.class("tr-actions").children(
      Button(h, { variant: "tonal", size: "sm", onPress: Message.BackToExamples() })
        .children(Icon(h, ArrowLeft), "Back to examples"),
      Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
    )
  )
}

export const Mythologies = Html.component({
  name: "DreamMythologies",
  props: Schema.Struct({}),
  model: Model,
  message: Message,
  restore: false
}).make({
  init,
  update: {
    Toggled: ($) => ({ ...$.model, open: !$.model.open, story: null }),
    PickedMotif: ($, { motif }) => ({ ...$.model, filter: motif }),
    OpenedStory: ($, { story }) => ({ ...$.model, story }),
    BackToExamples: ($) => ({ ...$.model, story: null }),
    ReturnedToDream: ($) => ({ ...$.model, open: false, story: null })
  },
  view: (h, model) => {
    const { open, filter, story } = model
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
        story !== null ? reading(h, story)
          : [
            h.p.class("tr-note").children("Choose an image. Explore how it appears in different stories."),
            h.div.class("tr-actions").attr("role", "group").attr("aria-label", "Filter by image").children(
              MOTIFS.map((motif) => h.button.attrs({
                type: "button", "aria-pressed": filter === motif.id ? "true" : "false"
              }).class("mn-btn", "mn-btn-sm", filter === motif.id ? "mn-btn-tonal" : "mn-btn-ghost")
                .on("click", Message.PickedMotif({ motif: motif.id })).children(`${motif.label} (${count(motif.id)})`))
            ),
            examples(h, filter),
            h.div.class("tr-actions").children(
              Button(h, { variant: "quiet", size: "sm", onPress: Message.ReturnedToDream() }).children("Return to dream")
            )
          ]
      )
    )
  }
})
