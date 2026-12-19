import { ChevronRight, Search } from "lucide"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Head, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Button, Icon, Landscape, Reflection, TextField, Theme } from "../../../../packages/ui/src/index.ts"
import { Account } from "../account/Auth.ts"
import { SessionState } from "../account/Access.ts"
import { Dream, formatStamp, formatTime, groupByDay, headingOf, parseDream } from "../domain/Dream.ts"
import { Keeps, PendingKeep } from "../journal/Keeps.ts"
import { JournalPage } from "../journal/Queries.ts"
import { failureText, localStatus, ProbeJournal } from "../journal/Status.ts"
import { noteReviews } from "../notes/Notes.ts"
import { AppRoute } from "../routes.ts"
import { Recordings } from "../review/Recordings.ts"
import { syncStates } from "../sync/Shared.ts"
import { SyncBadge } from "../sync/Views.ts"
import { ListTraining } from "../trainer/Data.ts"

const RemovalSummary = Schema.Struct({ total: Schema.Number, waiting: Schema.Number, unconfirmed: Schema.Number })

/** A wipe stays visible after its original recording disappears from the review list. */
const AudioRemovals = Html.component({
  name: "AudioRemovals", props: Schema.Struct({ ownerId: Schema.String }),
  model: RemovalSummary, message: RemovalSummary, restore: false
}).make({
  init: () => ({ total: 0, waiting: 0, unconfirmed: 0 }),
  update: (_, summary) => summary,
  subscriptions: ({ props }) => [syncStates(props.ownerId, ({ wipes, reports }) => {
    const receipts = new Map(reports.map(report => [report.id, report]))
    let waiting = 0, unconfirmed = 0
    for (const wipe of wipes) {
      const report = receipts.get(wipe.id)
      if (wipe.pending) waiting++
      else if (!wipe.local || !report || report.server !== "removed" || report.backup === "pending" ||
        report.devices.some(device => !device.confirmedAt)) unconfirmed++
    }
    return { total: wipes.length, waiting, unconfirmed }
  })],
  view: (h, model) => model.total === 0 ? h.span.attr("hidden", "") :
    h.details.class("sy-version").children(
      h.summary.class("sy-version-summary").children(
        h.span.class("sy-version-title").children("Audio removals"),
        h.span.class("sy-version-time").children(model.waiting ? `${model.waiting} waiting to sync`
          : model.unconfirmed ? `${model.unconfirmed} unconfirmed` : "View receipts")
      ),
      h.div.class("sy-version-body").children(
        model.waiting > 0 && h.p.class("settings-help").children("Open Somna online to send pending removals."),
        model.unconfirmed > 0 && h.p.class("settings-help").children("Some removal receipts are incomplete. An offline device may still hold a copy."),
        h.a.class("quiet-link").attr("href", AppRoute.Settings.href()).children("Settings → Sync → Audio removal receipts")
      )
    )
})

/** The two ways to explore a saved dream. Each opens on that dream's page, so nothing is written here. */
const SECTIONS = [
  { section: "reflection", title: "Self-reflection", note: "Personal notes, with an optional Jungian lens" },
  { section: "mythology", title: "World Mythologies", note: "Curated stories to browse and compare" }
] as const

const LogbookMessage = UiSchema.TaggedEnum({
  ClickedExplore: { section: Schema.Literals(["reflection", "mythology"]) },
  ClickedPage: { page: Schema.Number },
  ClickedRetry: {}, ToggleSearch: {}, Reset: {}, Words: { value: Schema.String }, Day: { value: Schema.String }
})

const Results = Html.ref("JournalResults", "div")
const blank = { search: false, words: "", day: "", page: 0 }

/** The first lines of a dream for its row: its body under the title, or all but the heading line. */
const excerptOf = (dream: Dream): string | null => {
  const { title, body } = parseDream(dream.text)
  const lines = body.split("\n")
  const rest = title === "" && lines.length > 1 ? lines.slice(1).join("\n").trim() : body
  return rest === "" ? null : rest.length > 160 ? `${rest.slice(0, 159).trimEnd()}…` : rest
}

/** A dream's page with its section already open. The address carries only the opaque id and the section's name. */
const sectionHref = (id: string, section: "reflection" | "mythology"): string =>
  AppRoute.Dream.href({ params: { id }, search: { section } })

/**
 * The dreams a section can be opened on: those on the page as it stands.
 * Loading, a failed read and a search with no matches each say only that, and
 * make no claim about the journal. Only a journal with nothing in it at all
 * is told how to begin.
 */
const exploreChoices = (
  h: Html.H<typeof LogbookMessage.Type>,
  result: { readonly rows: ReadonlyArray<Dream>; readonly total: number } | null,
  failed: boolean,
  saving: boolean,
  section: "reflection" | "mythology"
) => {
  // Each state says only what is true of it. Nobody is asked to choose until there is something to choose.
  if (failed) return h.p.class("tr-note").attr("role", "status").children("Couldn't open your dreams. Try again above.")
  if (result === null) return h.p.class("tr-note").attr("role", "status").children("Opening the journal…")
  if (result.total === 0) return saving
    ? h.p.class("tr-note").children("Waiting for your dream to be saved.")
    : h.div.class("tr-stack").children(
      h.p.class("tr-note").children("This opens on a dream you have saved. Keep a dream first, then come back to it here."),
      h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Capture.href()).children("New dream")
    )
  if (result.rows.length === 0) {
    return h.p.class("tr-note").children("No matching dreams. Clear the filters or choose another page.")
  }
  return h.div.class("tr-stack").children(
    h.p.class("tr-note").children("Choose a saved dream."),
    h.ul.class("explore-pick").attr("aria-label", "Saved dreams").children(
      result.rows.map(dream => h.li.key(dream.id).children(
        // A dream gone by the time it is opened is caught on its own page, which says so and offers a retry.
        h.a.attr("href", sectionHref(dream.id, section)).children(
          h.strong.children(headingOf(dream)),
          h.small.children(formatStamp(dream.createdAt))
        )
      ))
    )
  )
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
    pendingIds: Schema.Array(Schema.String),
    theme: Theme
  }),
  model: Schema.Struct({
    attempt: Schema.Number, page: Schema.Number, search: Schema.Boolean, words: Schema.String, day: Schema.String,
    /** The explore entry that is open. One at a time keeps the list short on a phone. */
    explore: Schema.NullOr(Schema.Literals(["reflection", "mythology"]))
  }),
  restore: false,
  message: LogbookMessage,
  reads: { keeps: Keeps },
  queries: {
    dreams: {
      query: JournalPage, debounce: "160 millis", dropPrevious: true, restore: false,
      args: ({ props, model }) => ({
        ownerId: props.ownerId, pendingIds: props.pendingIds, attempt: model.attempt, words: model.words, day: model.day, page: model.page
      })
    },
    ready: { query: ProbeJournal, args: ({ props }) => ({ ownerId: props.ownerId }) },
    training: { query: ListTraining, args: ({ props, model }) => ({ ownerId: props.ownerId, attempt: model.attempt }) }
  }
}).make({
  init: () => ({ attempt: 0, ...blank, explore: null }),
  update: {
    ClickedExplore: ($, { section }) => $.evolve({ explore: $.model.explore === section ? null : section }),
    ToggleSearch: ($) => $.evolve({ ...blank, search: !$.model.search }),
    Reset: ($) => $.evolve({ ...blank, search: true }),
    ClickedPage: ($, { page }) => $.evolve({ page }).run(HtmlCommand.focus(Results, () => Component.noop)),
    Words: ($, { value }) => $.evolve({ words: value, page: 0 }),
    Day: ($, { value }) => $.evolve({ day: value, page: 0 }),
    ClickedRetry: ($) => $.evolve({ attempt: (attempt) => attempt + 1 })
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Logbook")],
  view: (h, model) => {
    const { pending, saved } = h.reads.keeps
    const status = localStatus(h.props.session._tag, h.queries.ready)
    const result = AsyncResult.isSuccess(h.queries.dreams) ? h.queries.dreams.value : null
    const reviews = AsyncResult.isSuccess(h.queries.training) ? noteReviews(h.queries.training.value) : []
    const entry = (dream: Dream) => {
      const excerpt = excerptOf(dream)
      // A note with two answers is settled on the dream's page, in the section where the choice is
      // made. One marker per section: two notes that settle in the same place open the same view.
      const sections = [...new Set(reviews.filter((review) => review.dreamId === dream.id)
        .map((review) => review.section))]
      return h.article.class("entry").children(
        h.a.class("entry-link").attr("href", AppRoute.Dream.href({ params: { id: dream.id } })).children(
          h.p.class("entry-meta").children(formatTime(dream.createdAt), saved?.id === dream.id && " · Saved on this device"),
          h.h3.class("entry-title").children(headingOf(dream)),
          excerpt !== null && h.p.class("entry-text").children(excerpt)
        ),
        (dream.text.trim() !== "" || !!dream.voice) && dream.tags.length > 0 &&
          h.div.class("entry-tags").children(dream.tags.map((tag) => h.span.class("mn-tag").children(tag))),
        ...sections.map((section) =>
          h.p.class("entry-meta").children(
            h.a.class("quiet-link").attr("href", sectionHref(dream.id, section))
              .children(section === "reflection"
                ? "A note on this dream has two versions. Choose which to keep in Self-reflection."
                : "A note on this dream has two versions. Choose which to keep in World Mythologies.")
          )
        )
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
        pending.map(row => PendingKeep(h, {
          key: row.input.operationId, props: { row, inLogbook: true }, onEmit: { Edit: () => undefined }
        })),
        AudioRemovals(h, { key: "removals", props: { ownerId: h.props.ownerId } }),
        Recordings(h, { key: "voice", props: { ownerId: h.props.ownerId, compact: true, theme: h.props.theme } }),
        (model.search || result && result.total > 0) && h.div.class("log-search").children(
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
              h.span.attr("role", "status").children(result === null ? "" : result.count
                ? `${result.count} of ${result.total} ${result.total === 1 ? "dream" : "dreams"}`
                : "No matching dreams"),
              Button(h, { variant: "quiet", size: "sm", onPress: LogbookMessage.Reset() }).children("Clear filters"))
          )
        ),
        h.div.key("journal-results").ref(Results).attrs({ tabindex: "-1", role: "region", "aria-label": "Dream entries" }).children(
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
              if (value.total === 0) return pending.length > 0 ? null : h.div.class("empty").children(
                    Reflection(h, { class: "empty-mark" }),
                    h.h2.class("empty-title").children("No dreams yet"),
                    h.p.class("empty-text").children("Keep a few words, a tag or a reviewed recording to start your journal."),
                    h.a.class("mn-btn mn-btn-primary mn-btn-md").attr("href", AppRoute.Capture.href()).children("New dream")
                  )
              return h.div.children(
                value.pages > 1 && h.p.class("status-row").attr("role", "status").children(`Page ${value.page + 1} of ${value.pages}`),
                groupByDay(value.rows).map((group) =>
                    h.section.class("day").attr("aria-labelledby", h.id(group.key)).children(
                      h.h2.class("day-heading").id(h.id(group.key)).children(
                        h.span.class("day-name").children(group.day),
                        h.span.class("day-sub").children(group.weekday)
                      ),
                      group.dreams.map((dream) => h.div.key(dream.id).children(entry(dream)))
                    )
                  ),
                value.pages > 1 && h.div.class("log-search-count").children(
                  Button(h, { variant: "quiet", disabled: value.page === 0,
                    onPress: LogbookMessage.ClickedPage({ page: value.page - 1 }) }).children("Newer dreams"),
                  Button(h, { variant: "quiet", disabled: value.page + 1 >= value.pages,
                    onPress: LogbookMessage.ClickedPage({ page: value.page + 1 }) }).children("Older dreams")
                )
              )
            }
          })),
        h.a.class("tr-invitation").attr("href", AppRoute.Trainer.href()).children(
          h.strong.children("Interested in lucid dreaming?"),
          h.span.children("Explore the Trainer →")
        ),
        // Both open on a saved dream, so the reader picks the dream first. The
        // list is the page of dreams as it stands, under the same search and
        // paging as the Logbook above.
        SECTIONS.map(section => h.section.class("tr-card explore-entry").attr("aria-label", section.title).children(
          h.button.attrs({
            type: "button", "aria-expanded": model.explore === section.section ? "true" : "false"
          }).class("explore-head").on("click", LogbookMessage.ClickedExplore({ section: section.section })).children(
            h.span.class("tr-actions").children(
              Icon(h, ChevronRight),
              h.strong.children(section.title),
              h.small.children(section.note)
            )
          ),
          model.explore === section.section && h.div.class("tr-stack").children(
            exploreChoices(h, result, AsyncResult.isFailure(h.queries.dreams), pending.length > 0, section.section)
          )
        ))
      )
    )
  }
})
