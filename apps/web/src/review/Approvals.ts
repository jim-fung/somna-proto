import { Effect, Layer, Schema } from "effect"
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { reviewReceipt } from "../../../../packages/database/browser/voice.ts"
import { ReviewChoices, VoiceApproval, VoiceItem } from "../../../../packages/domain/src/voice.ts"
import { JournalTag } from "../domain/Dream.ts"
import { localChange } from "../sync/Runtime.ts"
import { StoreReview } from "./Review.ts"

// Owned by the unlocked account. A submitted review outlives its route.
// The full request exists only for the lifetime of the initial command.
// A lost response is checked by receipt, never by submitting a new approval.
const Action = Schema.Literals(["keep", "later", "confirm", "discard", "trash"])
/** The decisions that remove the recording. */
const Final = Schema.Literals(["confirm", "discard", "trash"])

export const ReviewRequest = Schema.Struct({
  ownerId: Schema.String,
  action: Action,
  item: VoiceItem,
  text: Schema.String,
  review: ReviewChoices,
  approval: Schema.NullOr(VoiceApproval)
})
export type ReviewRequest = typeof ReviewRequest.Type

const Target = { ownerId: Schema.String, id: Schema.String }
const Reference = Schema.Struct({ ...Target, action: Action, revision: Schema.Number })
type Reference = typeof Reference.Type
const Progress = Schema.Literals(["saving", "checking", "cleanup", "uncertain", "saved", "rejected"])
const Outcome = Schema.Struct({ reference: Reference, phase: Progress, reason: Schema.String })
type Outcome = typeof Outcome.Type
const Waiting = Schema.Struct({
  ...Outcome.fields,
  // Only personal edits can be rescued if the editor unmounts and the save fails.
  notes: Schema.String, tags: Schema.Array(Schema.String)
})
const Model = Schema.Array(Waiting)
export const ReviewMessage = UiSchema.TaggedEnum({
  Decide: { request: ReviewRequest },
  Recheck: Target,
  Release: Target,
  Settled: { outcome: Outcome }
})

export const waiting = (rows: typeof Model.Type, ownerId: string, id: string) =>
  rows.find(row => row.reference.ownerId === ownerId && row.reference.id === id)

const isFinal = (action: Reference["action"]) => Schema.is(Final)(action)
const operationOf = ({ id, action, revision }: Reference) =>
  (action === "trash" ? "trash-" : "review-") + id + "-" + revision

const finish = (reference: Reference, phase: Outcome["phase"], reason = "") =>
  ReviewMessage.Settled({ outcome: { reference, phase, reason } })

// The worker serializes this read behind the original write. No reply from
// storage leaves the operation locked. A live recording is never removed here.
const inspect = (ref: Reference) => Effect.tryPromise(() => reviewReceipt(ref.ownerId, ref.id)).pipe(
  Effect.match({
    onFailure: () => finish(ref, "uncertain"),
    onSuccess: receipt => {
      if (!receipt.removed) return finish(ref, "rejected", "The recording is still available. Review your choices before trying again.")
      if (ref.action !== "discard" && receipt.operationId !== operationOf(ref)) {
        return finish(ref, "rejected", "This recording was removed by another decision.")
      }
      localChange(ref.ownerId, ref.id)
      return finish(ref, receipt.cleanup ? "cleanup" : "saved")
    }
  })
)

class Settle extends Command.Service<Settle>()("somna/review/SettleApproval", {
  args: { reference: Reference, request: Schema.NullOr(ReviewRequest) },
  success: ReviewMessage,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const store = yield* StoreReview
    return ({ reference: ref, request }) => {
      if (!request) return inspect(ref)
      return store(request).pipe(Effect.flatMap(reply => {
        if (reply._tag === "Saved") return Effect.succeed(finish(ref, "saved"))
        if (reply._tag === "CleanupPending") {
          localChange(ref.ownerId, ref.id)
          return Effect.succeed(finish(ref, "cleanup"))
        }
        if (reply._tag === "Failed" && reply.uncertain && isFinal(ref.action)) return inspect(ref)
        return Effect.succeed(finish(ref, "rejected", reply._tag === "Failed" ? reply.reason : "Check this review again."))
      }))
    }
  }))
}
export const approvalLayer = Settle.layer.pipe(Layer.provide(StoreReview.layer))

export const ReviewApprovals = Html.component({
  name: "AccountReviewApprovals",
  model: Model,
  message: ReviewMessage,
  shares: { value: ({ model }) => model, receives: ["Decide", "Recheck", "Release"] },
  restore: false
}).make({
  init: () => [],
  update: {
    Decide: ($, { request }) => {
      const { ownerId, item, action } = request
      const { id, revision, notes, tags } = item
      if (waiting($.model, ownerId, id)) return $.model
      const reference = { ownerId, id, action, revision }
      return $.set([...$.model, { reference, notes, tags, phase: "saving", reason: "" }])
        .run(Settle.make({ reference, request }))
    },
    Recheck: ($, { ownerId, id }) => {
      const row = waiting($.model, ownerId, id)
      if (!row || (row.phase !== "cleanup" && row.phase !== "uncertain")) return $.model
      return $.set($.model.map(r => r === row ? { ...r, phase: "checking" as const } : r))
        .run(Settle.make({ reference: row.reference, request: null }))
    },
    Release: ($, { ownerId, id }) => {
      const row = waiting($.model, ownerId, id)
      if (!row || (row.phase !== "saved" && row.phase !== "rejected")) return $.model
      return $.model.filter(r => r !== row)
    },
    Settled: ($, { outcome }) => {
      const { ownerId, id, action, revision } = outcome.reference
      const row = waiting($.model, ownerId, id)
      if (!row || row.reference.revision !== revision || row.reference.action !== action ||
          (row.phase !== "saving" && row.phase !== "checking")) return $.model
      return $.model.map(r => r !== row ? r : {
        ...outcome,
        notes: outcome.phase === "rejected" || outcome.phase === "uncertain" ? row.notes : "",
        tags: outcome.phase === "rejected" || outcome.phase === "uncertain" ? row.tags : []
      })
    }
  }
})
