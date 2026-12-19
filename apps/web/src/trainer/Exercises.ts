import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { Dream } from "../domain/Dream.ts"
import { Technique, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { Rehearsal, mildPlan, wildPlan } from "./tools/Rehearsal.ts"
import { Reality } from "./tools/Reality.ts"
import { Signs } from "./tools/Signs.ts"
import { Stabilize } from "./tools/Stabilize.ts"
import { Targets } from "./tools/Targets.ts"
import { WakeBack } from "./tools/WakeBack.ts"

/**
 * The exercise of one technique. Only the chosen technique's tool is
 * mounted; each keeps its own practice records through the trainer's save.
 */
export const Exercises = Html.component({
  name: "Exercises",
  props: Schema.Struct({
    ownerId: Schema.String,
    dreams: Schema.Array(Dream),
    records: Schema.Array(TrainingRecord),
    technique: Technique
  }),
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { ownerId, dreams, records } = h.props
    const props = { ownerId, dreams, records }
    switch (h.props.technique) {
      case "signs":
        return Signs(h, { key: "signs", props })
      case "reality":
        return Reality(h, { key: "reality", props })
      case "targets":
        return Targets(h, { key: "targets", props })
      case "mild":
        return Rehearsal(h, { key: "mild", props: { ...props, plan: mildPlan } })
      case "wbtb":
        return WakeBack(h, { key: "wbtb", props })
      case "wild":
        return Rehearsal(h, { key: "wild", props: { ...props, plan: wildPlan } })
      default:
        return Stabilize(h, { key: "stabilize", props })
    }
  }
})
