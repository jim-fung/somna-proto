import { Effect, Layer, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { CircleAlert } from "lucide"
import { Button, Icon, Spinner } from "../../../../packages/ui/src/index.ts"
import { Dream, JournalTag, SaveInput, firstLine, formatTime } from "../domain/Dream.ts"
import { AppRoute } from "../routes.ts"
import { localChange } from "../sync/Runtime.ts"
import { Journal, JournalCode, certainlyNotCommitted, describeCode } from "./Journal.ts"

const State = UiSchema.TaggedEnum({
  Saving: {}, Checking: {}, Uncertain: {}, Missing: {}, Rejected: { code: JournalCode }
})
const Waiting = Schema.Struct({
  ownerId: Schema.String, input: SaveInput, state: State, inspecting: Schema.Boolean
})
type Waiting = typeof Waiting.Type

// Retain only the identity and timestamp of the last acknowledgement. Its
// text belongs to the originating editor and the encrypted journal.
export const Receipt = Schema.Struct({ operationId: Schema.String, id: Schema.String, updatedAt: Schema.Number })
const Operation = { operationId: Schema.String }
export const KeepMessage = UiSchema.TaggedEnum({
  Submit: { ownerId: Schema.String, input: SaveInput },
  Retry: Operation,
  Check: Operation,
  Edit: Operation,
  Committed: { receipt: Receipt },
  Unresolved: { ...Operation, state: State, inspection: Schema.Boolean }
})

const sameEntry = (input: SaveInput, dream: Dream) =>
  input.id === dream.id && dream.revision === 1 && input.createdAt === dream.createdAt &&
  input.text === dream.text && input.tags.length === dream.tags.length &&
  input.tags.every((tag, index) => tag === dream.tags[index])

class Settle extends Command.Service<Settle>()("somna/journal/SettleKeep", {
  args: { ownerId: Schema.String, input: SaveInput, mode: Schema.Literals(["write", "check", "inspect"]) },
  success: KeepMessage,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const journal = yield* Journal
    return ({ ownerId, input, mode }) => {
      const { operationId, id } = input
      const unresolved = (state: typeof State.Type) =>
        KeepMessage.Unresolved({ operationId, state, inspection: mode === "inspect" })
      const resolve = (dream: Dream) => sameEntry(input, dream)
        ? KeepMessage.Committed({ receipt: { operationId, id, updatedAt: dream.updatedAt } })
        : unresolved(State.Uncertain())
      const check = journal.lookup(ownerId, operationId).pipe(
        Effect.tap(dream => Effect.sync(() => {
          if (dream && sameEntry(input, dream)) localChange(ownerId, id)
        })),
        Effect.match({
          onSuccess: dream => dream === null ? unresolved(State.Missing()) : resolve(dream),
          onFailure: () => unresolved(State.Uncertain())
        })
      )
      if (mode !== "write") return check
      return journal.save(ownerId, input).pipe(Effect.matchEffect({
        onSuccess: dream => Effect.succeed(resolve(dream)),
        onFailure: error => certainlyNotCommitted(error.code)
          ? Effect.succeed(unresolved(State.Rejected({ code: error.code })))
          : check
      }))
    }
  }))
}
export const keepLayer = Settle.layer.pipe(Layer.provide(Journal.layer))

const editable = (row: Waiting) => row.state._tag === "Rejected" || row.state._tag === "Missing"

// Hosted by the unlocked account. Navigation only replaces the observers.
// No route, browser storage or restored UI snapshot carries these drafts.
export const Keeps = Html.component({
  name: "AccountKeeps",
  model: Schema.Struct({ pending: Schema.Array(Waiting), saved: Schema.NullOr(Receipt) }),
  message: KeepMessage,
  shares: { value: ({ model }) => model, receives: ["Submit", "Check", "Retry", "Edit"] },
  restore: false
}).make({
  init: () => ({ pending: [], saved: null }),
  update: {
    Submit: ($, { ownerId, input }) => {
      if ($.model.pending.some(p => p.input.id === input.id) || $.model.saved?.id === input.id) return $.model
      const row = { ownerId, input, state: State.Saving(), inspecting: false }
      return $.evolve({ pending: [...$.model.pending, row], saved: null }).run(Settle.make({ ownerId, input, mode: "write" }))
    },
    Check: ($, { operationId }) => {
      const row = $.model.pending.find(p => p.input.operationId === operationId)
      if (!row || row.inspecting || (row.state._tag !== "Saving" && row.state._tag !== "Uncertain")) return $.model
      const inspect = row.state._tag === "Saving"
      const pending = $.model.pending.map(p => p !== row ? p :
        { ...p, inspecting: inspect, state: inspect ? p.state : State.Checking() })
      return $.evolve({ pending }).run(Settle.make({ ownerId: row.ownerId, input: row.input, mode: inspect ? "inspect" : "check" }))
    },
    Retry: ($, { operationId }) => {
      const row = $.model.pending.find(p => p.input.operationId === operationId)
      if (!row || !editable(row)) return $.model
      const pending = $.model.pending.map(p => p !== row ? p : { ...p, state: State.Saving() })
      return $.evolve({ pending }).run(Settle.make({ ownerId: row.ownerId, input: row.input, mode: "write" }))
    },
    Edit: ($, { operationId }) => $.evolve({
      pending: $.model.pending.filter(p => p.input.operationId !== operationId || !editable(p))
    }),
    Unresolved: ($, { operationId, state, inspection }) => $.evolve({
      pending: $.model.pending.map(p => {
        if (p.input.operationId !== operationId) return p
        // A read racing a still-running write cannot establish that it failed.
        if (inspection) return p.inspecting ? { ...p, inspecting: false } : p
        return { ...p, state, inspecting: false }
      })
    }),
    Committed: ($, { receipt }) => {
      const pending = $.model.pending.filter(p => p.input.operationId !== receipt.operationId)
      return pending.length === $.model.pending.length ? $.model : $.evolve({ pending, saved: receipt })
    }
  }
})

const Action = UiSchema.TaggedEnum({ Check: {}, Retry: {}, Edit: {} })
const Events = UiSchema.TaggedEnum({ Edit: { input: SaveInput } })
export const PendingKeep = Html.component({
  name: "PendingKeep",
  props: Schema.Struct({ row: Waiting, inLogbook: Schema.Boolean }),
  model: Schema.Null, message: Action, events: Events, reads: { keeps: Keeps }, restore: false
}).make({
  init: () => null,
  update: {
    Check: $ => $.send(Keeps, KeepMessage.Check({ operationId: $.props.row.input.operationId })),
    Retry: $ => $.send(Keeps, KeepMessage.Retry({ operationId: $.props.row.input.operationId })),
    Edit: $ => $.emit(Events.Edit({ input: $.props.row.input }))
  },
  view: h => {
    const { row, inLogbook } = h.props
    const { input, state, inspecting } = row
    const busy = state._tag === "Saving" || state._tag === "Checking"
    const note = busy ? "Checking this save…"
      : state._tag === "Rejected" ? describeCode(state.code)
      : state._tag === "Missing" ? "This save didn’t reach the journal. Your words are still here."
      : "No confirmation yet. Check this save before trying again."
    return h.article.class("entry entry-pending").children(
      h.p.class("entry-meta").children(formatTime(input.createdAt)),
      h.h3.class("entry-title").children(firstLine(input.text, 60) || input.tags.join(" · ")),
      h.p.class("pending-note").attr("role", "status").children(busy ? Spinner(h) : Icon(h, CircleAlert), note),
      h.div.class("composer-actions").children(
        editable(row) && (inLogbook
          ? h.a.class("quiet-link").attr("href", AppRoute.Capture.href()).children("Return to Capture")
          : Button(h, { variant: "ghost", onPress: Action.Edit() }).children("Back to your words")),
        editable(row)
          ? Button(h, { onPress: Action.Retry() }).children("Retry this save")
          : Button(h, { disabled: inspecting || state._tag === "Checking", onPress: Action.Check() }).children("Check this save"),
        !inLogbook && h.a.class("quiet-link").attr("href", AppRoute.Logbook.href()).children("View Logbook")
      )
    )
  }
})
