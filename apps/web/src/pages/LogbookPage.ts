import { BookOpen, Search, Sparkles } from "lucide"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Head, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Icon, Landscape, Reflection, TextField, Theme } from "../../../../packages/ui/src/index.ts"
import { Account } from "../account/Auth.ts"
import { SessionState } from "../account/Access.ts"
import { Dream, formatTime, groupByDay, headingOf, parseDream } from "../domain/Dream.ts"
import { failureText, ListDreams, localStatus, ProbeJournal } from "../journal/Status.ts"
import { AppRoute } from "../routes.ts"
import { Recordings } from "../review/Recordings.ts"
import { SyncBadge } from "../sync/Views.ts"

const LogbookMessage = UiSchema.TaggedEnum({
  ClickedRetry: {}, ToggleSearch: {}, Reset: {}, Words: { value: Schema.String }, Day: { value: Schema.String }
})

const blank = { search: false, words: "", day: "" }
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
const localDate = (time: number) => {
  const date = new Date(time)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, "0")).join("-")
}

// Search only visible entries. A separate index could keep expired text.
const matching = (dreams: readonly Dream[], words: string, day: string) => {
  const terms = fold(words).split(/\s+/).filter(Boolean)
  return dreams.filter(dream => {
    if (day && localDate(dream.createdAt) !== day) return false
    if (!terms.length) return true
    const text = fold([dream.text, dream.voice?.transcript, dream.voice?.tone, ...dream.tags].join(" "))
    return terms.every(t => text.includes(t))
  })
}

/** The first lines of a dream for its row: its body under the title, or all but the heading line. */
const excerptOf = (dream: Dream): string | null => {
  const { title, body } = parseDream(dream.text)
  const lines = body.split("\n")
  const rest = title === "" && lines.length > 1 ? lines.slice(1).join("\n").trim() : body
  return rest === "" ? null : rest.length > 160 ? `${rest.slice(0, 159).trimEnd()}…` : rest
}

/**
 * The journal on this phone, newest first. A list that hasn't answered is
 * never drawn as an empty one, and nothing here speaks for any other device.
 */
export const LogbookPage = Html.component({
  name: "LogbookPage",
  props: Schema.Struct({
    ownerId: Schema.String,
    account: Schema.NullOr(Account),
    session: SessionState,
    theme: Theme
  }),
  model: Schema.Struct({ attempt: Schema.Number, search: Schema.Boolean, words: Schema.String, day: Schema.String }),
  restore: false,
  message: LogbookMessage,
  queries: {
    dreams: { query: ListDreams, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) },
    ready: { query: ProbeJournal, args: ({ props }) => ({ ownerId: props.ownerId }) }
  }
}).make({
  init: () => ({ attempt: 0, ...blank }),
  update: {
    ToggleSearch: ($) => $.evolve({ ...blank, search: !$.model.search }),
    Reset: ($) => $.evolve({ ...blank, search: true }),
    Words: ($, { value }) => $.evolve({ words: value }),
    Day: ($, { value }) => $.evolve({ day: value }),
    ClickedRetry: ($) => $.evolve({ attempt: (attempt) => attempt + 1 })
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Logbook")],
  view: (h, model) => {
    const status = localStatus(h.props.session._tag, h.queries.ready)
    const entry = (dream: Dream) => {
      const excerpt = excerptOf(dream)
      return h.article.class("entry").children(
        h.a.class("entry-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } })).children(
          h.p.class("entry-meta").children(formatTime(dream.createdAt)),
          h.h3.class("entry-title").children(headingOf(dream)),
          excerpt !== null && h.p.class("entry-text").children(excerpt)
        ),
        (dream.text.trim() !== "" || !!dream.voice) && dream.tags.length > 0 &&
          h.div.class("entry-tags").children(dream.tags.map((tag) => h.span.class("mn-tag").children(tag)))
      )
    }
    return h.div.class("page page-logbook").children(
      h.section.class("hero hero-logbook").children(
        Landscape(h, h.props.theme),
        h.div.class("hero-body").children(
          h.h1.class("hero-title").children("Logbook"),
          h.p.class("hero-sub").children("Your dreams across devices.")
        )
      ),
      h.div.class("page-body").children(
        status.offline && AsyncResult.isFailure(h.queries.ready) &&
          h.p.class("status-row is-offline").children(h.span.class("dot"), status.text),
        SyncBadge(h, { key: "sync", props: { ownerId: h.props.ownerId } }),
        Recordings(h, { key: "voice", props: { ownerId: h.props.ownerId, compact: true, theme: h.props.theme } }),
        AsyncResult.match(h.queries.dreams, {
          onInitial: () =>
            h.div.class("skeleton").attr("role", "status").attr("aria-label", "Opening the journal").children(
              h.div.class("skeleton-line is-lg"),
              h.div.class("skeleton-line"),
              h.div.class("skeleton-line"),
              h.div.class("skeleton-line")
            ),
          onFailure: (failure) =>
            h.div.class("empty").children(
              h.h2.class("empty-title").children("Couldn't open the journal"),
              h.p.class("empty-text").children(failureText(failure, "On-device storage didn't answer.")),
              h.button.class("mn-btn mn-btn-primary mn-btn-md").on("click", LogbookMessage.ClickedRetry()).children("Try again")
            ),
          onSuccess: ({ value }) => {
            if (value.length === 0) return h.div.class("empty").children(
                  Reflection(h, { class: "empty-mark" }),
                  h.h2.class("empty-title").children("No dreams yet"),
                  h.p.class("empty-text").children("Keep a few words, a tag or a reviewed recording to start your journal."),
                  h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Capture.href()).children("New dream")
                )
            const visible = model.search ? matching(value, model.words, model.day) : value
            return h.div.children(
              h.div.class("log-search").children(
                h.button.class("quiet-link", "log-search-toggle")
                  .attrs({ type: "button", "aria-expanded": model.search ? "true" : "false" })
                  .on("click", LogbookMessage.ToggleSearch()).children(
                    Icon(h, Search), model.search ? "Close search" : "Find a dream"),
                model.search && h.div.class("log-search-fields").attr("role", "search").children(
                  TextField(h, { key: "words", label: "Words or tags", value: model.words, error: null, type: "search",
                    placeholder: "Water, flying, heimwee…", autocomplete: "off", autocapitalize: "none", spellcheck: false,
                    maxlength: 128, onUpdate: value => LogbookMessage.Words({ value }) }),
                  h.label.class("mn-field").children(h.span.class("mn-label").children("Date on this device"),
                    h.input.class("mn-input").attr("type", "date").value(model.day)
                      .on("input", ({ value }) => LogbookMessage.Day({ value }))),
                  h.div.class("log-search-count").children(
                    h.span.attr("role", "status").children(visible.length
                      ? `${visible.length} of ${value.length} ${value.length === 1 ? "dream" : "dreams"}`
                      : "No matching dreams"),
                    Button(h, { variant: "quiet", size: "sm", onPress: LogbookMessage.Reset() }).children("Clear filters"))
                )
              ),
              groupByDay(visible).map((group) =>
                  h.section.class("day").attr("aria-labelledby", h.id(group.key)).children(
                    h.h2.class("day-heading").id(h.id(group.key)).children(
                      h.span.class("day-name").children(group.day),
                      h.span.class("day-sub").children(group.weekday)
                    ),
                    group.dreams.map((dream) => h.div.key(dream.id).children(entry(dream)))
                  )
                ))
          }
        }),
        h.a.class("tr-invitation").attr("href", AppRoute.Trainer.href()).children(
          h.strong.children("Interested in lucid dreaming?"),
          h.span.children("Explore the Trainer →")
        ),
        h.div.class("placeholders").children(
          h.div.class("placeholder-card").children(
            Icon(h, Sparkles),
            h.span.class("placeholder-title").children("Self-Reflection & Decolonized Jungian Psychology"),
            h.span.class("placeholder-note").children("Coming in V2")
          ),
          h.div.class("placeholder-card").children(
            Icon(h, BookOpen),
            h.span.class("placeholder-title").children("World Mythologies"),
            h.span.class("placeholder-note").children("Coming in V2")
          )
        )
      )
    )
  }
})
