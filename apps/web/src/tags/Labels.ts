import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Html } from "effect/ui/html"
import { ListTraining } from "../trainer/Data.ts"
import { tagView } from "./Catalogue.ts"

/** Show the same names on raw capture, review and recovery records as in the journal. */
export const Labels = Html.component({
  name: "TagLabels",
  props: Schema.Struct({ ownerId: Schema.String, tags: Schema.Array(Schema.String), compact: Schema.optionalKey(Schema.Boolean) }),
  model: Schema.Null, message: Schema.Never,
  queries: { library: { query: ListTraining, args: ({ props }) => ({ ownerId: props.ownerId, attempt: 0 }) } }
}).make({
  init: () => null,
  update: $ => $.model,
  view: h => {
    const { library } = h.queries
    const tags = AsyncResult.isSuccess(library) ? tagView(library.value, []).labels(h.props.tags) : h.props.tags
    return h.props.compact ? h.span.children(tags.join(" · ")) :
      h.div.class("entry-tags").children(tags.map(tag => h.span.class("mn-tag").children(tag)))
  }
})
