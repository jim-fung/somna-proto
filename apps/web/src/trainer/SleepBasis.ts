/**
 * The shared basis of automatic nights: one time zone and one set of sleep
 * hours for the whole account, so every phone groups a journal the same way.
 *
 * The parent passes the trainer records and the dreams. The device's own zone
 * and the hours kept in Settings are offered as the basis to confirm; nothing
 * is saved until the person has seen what regrouping does and chooses to.
 * The zone of this device stays how times are shown, whichever basis is chosen.
 */
import { Effect, Layer, Schema, Stream } from "effect"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { TrainingItem, TrainingRecord } from "../../../../packages/domain/src/training.ts"
import { Button, Notice } from "../../../../packages/ui/src/index.ts"
import { Dream, JournalTag } from "../domain/Dream.ts"
import { PreferencesProvider } from "../settings/Preferences.ts"
import { saveTraining } from "./Data.ts"
import { manualAssignments, sleepBasis, sleepBasisItem, sleepBasisId, sleepGroups, zoneName, zoneSupported, type SleepBasis } from "./Sleep.ts"

const Props = Schema.Struct({
  ownerId: Schema.String,
  records: Schema.Array(TrainingRecord),
  dreams: Schema.Array(Dream)
})

/** A basis offered to the person: this device's zone and the hours kept in Settings. */
const Offer = Schema.Struct({ zone: Schema.String, start: Schema.String, end: Schema.String })
type Offer = typeof Offer.Type

const Model = Schema.Struct({
  /** The zone of this device, read once when the screen opens. */
  zone: Schema.String,
  /** The basis that was previewed, or null when none is. */
  offer: Schema.NullOr(Offer),
  /** What confirming the offer does. Empty while none is previewed. */
  lines: Schema.Array(Schema.String),
  saving: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String)
})
type Model = typeof Model.Type

const Message = UiSchema.TaggedEnum({
  ZoneRead: { zone: Schema.String },
  ClickedPreview: { offer: Offer },
  ClickedAdopt: { offer: Offer },
  ClickedCancel: {},
  Saved: {},
  Failed: {}
})
type Message = typeof Message.Type

// ---- What confirming a basis does --------------------------------------------------------------

/** Only what counts for sleep: nothing cleared and nothing in conflict. */
const eligible = (records: ReadonlyArray<TrainingRecord>): ReadonlyArray<TrainingItem> =>
  records.filter((record) => record.item.deleted !== true && record.conflict === undefined).map((record) => record.item)

const basisOf = (offer: Offer): SleepBasis => ({ zone: offer.zone, hours: { start: offer.start, end: offer.end }, confirmed: true })

const sameBasis = (a: SleepBasis, b: SleepBasis): boolean => a.zone === b.zone && a.hours.start === b.hours.start && a.hours.end === b.hours.end

/** `Europe/Amsterdam, 23:00 – 07:00`. */
const named = (basis: SleepBasis): string => `${basis.zone}, ${basis.hours.start} – ${basis.hours.end}`

/**
 * What confirming `offer` changes, in plain words. Dreams are followed by id,
 * so a dream that stays in its session is not a change. Manual moves and
 * invitations are never written; the lines only say where they end up.
 */
export const regrouping = (
  dreams: ReadonlyArray<Pick<Dream, "id" | "createdAt">>,
  records: ReadonlyArray<TrainingRecord>,
  offer: Offer,
): ReadonlyArray<string> => {
  const items = eligible(records)
  const now = sleepBasis(items)
  const next = basisOf(offer)
  if (sameBasis(now, next)) return ["This is already the basis of your nights. Nothing changes."]

  const before = sleepGroups(dreams, items, now.hours)
  const after = sleepGroups(dreams, [...items.filter((item) => item.id !== sleepBasisId), sleepBasisItem(next, 0)], next.hours)
  const beforeOf = new Map(before.flatMap((group) => group.dreamIds.map((id) => [id, group.id] as const)))
  const afterOf = new Map(after.flatMap((group) => group.dreamIds.map((id) => [id, group.id] as const)))

  let moved = 0
  let joined = 0
  let left = 0
  for (const { id } of dreams) {
    const was = beforeOf.get(id)
    const becomes = afterOf.get(id)
    if (was === becomes) continue
    if (was === undefined) joined += 1
    else if (becomes === undefined) left += 1
    else moved += 1
  }

  const sessions = new Set(after.map((group) => group.id))
  const latest = new Map<string, TrainingItem>()
  for (const item of items) {
    if (item.kind !== "assignment" || item.deleted === true || item.sessionId === undefined) continue
    const known = latest.get(item.id)
    if (known === undefined || known.updatedAt <= item.updatedAt) latest.set(item.id, item)
  }
  const manual = [...manualAssignments(items)].filter((key) => {
    const item = latest.get(`assignment:${key}`)
    return item === undefined || sessions.has(item.sessionId as string)
  }).length
  const invitations = items.filter((item) => item.kind === "answer" && item.id.includes(":sleep:"))
  const keptInvitations = invitations.filter((item) => sessions.has(item.id.slice(item.id.lastIndexOf(":sleep:") + ":sleep:".length))).length

  return [
    `Nights will follow ${named(next)} instead of ${now.confirmed ? named(now) : `${named(now)} (UTC, until you choose)`}.`,
    `You have ${before.length} sessions now and would have ${after.length} after the change.`,
    moved === 0 && joined === 0 && left === 0
      ? "No dream changes session."
      : [
          moved === 0 ? null : `${moved} ${moved === 1 ? "dream moves" : "dreams move"} to a different session`,
          joined === 0 ? null : `${joined} ${joined === 1 ? "dream joins" : "dreams join"} a session`,
          left === 0 ? null : `${left} ${left === 1 ? "dream leaves" : "dreams leave"} every session`,
        ].filter((line): line is string => line !== null).join(", ") + ".",
    manual === 0 ? "You have no manual moves." : `Your ${manual} manual ${manual === 1 ? "move stays" : "moves stay"} where you put them.`,
    invitations.length === 0
      ? "No invitation is affected."
      : keptInvitations === invitations.length
        ? `All ${invitations.length} invitations stay with their sessions.`
        : `${keptInvitations} of ${invitations.length} invitations stay with their sessions. The others belong to a night that is no longer grouped.`,
  ]
}

class ReadZone extends Command.Service<ReadZone>()("somna/trainer/ReadZone", { success: Message }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sync(() => Message.ZoneRead({ zone: zoneName() }))))
}

class AdoptSleepBasis extends Command.Service<AdoptSleepBasis>()("somna/trainer/AdoptSleepBasis", {
  args: { ownerId: Schema.String, offer: Offer },
  success: Message,
  invalidates: () => [JournalTag]
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ ownerId, offer }) =>
    Effect.tryPromise(() => saveTraining(ownerId, [sleepBasisItem(basisOf(offer), Date.now())])).pipe(
      Effect.as(Message.Saved()),
      // The reason stays with the data layer; the screen says only that nothing changed.
      Effect.catch(() => Effect.succeed(Message.Failed()))
    )
  ))
}

// ---- The screen -------------------------------------------------------------------------------

const idle = (zone: string): Model => ({ zone, offer: null, lines: [], saving: false, error: null, notice: null })

/**
 * Shows the basis every device groups nights by, and lets the person confirm
 * this device's zone and the hours from Settings as that basis after seeing how
 * many sessions and dreams regroup. This zone is also how times are shown; a
 * basis chosen elsewhere does not change the clock on this phone.
 */
export const SleepBasisTools = Html.component({
  name: "SleepBasisTools",
  props: Props,
  model: Model,
  message: Message,
  restore: false,
  reads: { preferences: PreferencesProvider }
}).make({
  init: $ => $.set(idle("")).run(ReadZone.make()),
  update: {
    ZoneRead: ($, { zone }) => zone === $.model.zone ? $.model : idle(zone),
    ClickedPreview: ($, { offer }) => ({ ...$.model, offer, lines: [...regrouping($.props.dreams, $.props.records, offer)], saving: false, error: null, notice: null }),
    ClickedAdopt: ($, { offer }) => {
      if ($.model.saving || $.model.offer === null || JSON.stringify($.model.offer) !== JSON.stringify(offer)) return $.model
      const lines = regrouping($.props.dreams, $.props.records, offer)
      if (JSON.stringify(lines) !== JSON.stringify($.model.lines)) {
        return { ...$.model, offer: null, lines: [], error: "These sessions changed. Preview the regrouping again." }
      }
      return $.evolve({ saving: true, error: null }).run(AdoptSleepBasis.make({ ownerId: $.props.ownerId, offer }))
    },
    ClickedCancel: ($) => ($.model.saving ? $.model : { ...$.model, offer: null, lines: [], error: null }),
    Saved: ($) => ({ ...$.model, offer: null, lines: [], saving: false, error: null, notice: "Saved here. Other devices will use these hours and zone after sync." }),
    Failed: ($) => ({ ...$.model, saving: false, error: "It couldn't be saved. Nothing has changed. Try again." })
  },
  subscriptions: () => [
    Subscription.make("zone", Stream.merge(Stream.fromEventListener(window, "focus"),
      Stream.fromEventListener(document, "visibilitychange")).pipe(
      Stream.filter(() => !document.hidden), Stream.map(() => Message.ZoneRead({ zone: zoneName() }))))
  ],
  view: (h, model) => {
    if (!model.zone) return h.p.class("ss-help").children("Checking your time zone…")
    if (h.props.records.some(record => record.item.id === sleepBasisId && record.conflict)) {
      return h.p.class("ss-help").children("Resolve the conflicting sleep hours in History before changing them.")
    }
    const now = sleepBasis(eligible(h.props.records))
    const known = zoneSupported(model.zone)
    const sleep = h.reads.preferences.prefs.sleep
    const offer: Offer = { zone: model.zone, start: sleep.start, end: sleep.end }
    const current = now.confirmed && known && sameBasis(now, basisOf(offer))
    const busy = model.saving || h.isRunning(AdoptSleepBasis)
    const shown = model.offer

    return h.section.class("ss").attr("aria-label", "Sleep hours for grouping").children(
      h.h3.class("ss-tool-title").children("How nights are grouped"),
      h.p.class("ss-help").children(
        `Every device groups your dreams into nights by ${now.confirmed ? named(now) : `${named(now)}, the fixed hours used until you choose`}.`,
        ` This device displays times in ${model.zone}. Travelling leaves your groups unchanged.`
      ),
      model.notice !== null && Notice(h, { tone: "success", children: [model.notice] }),
      !now.confirmed && Notice(h, {
        tone: "info",
        children: ["Nights are not set to your hours yet. Confirm them once and every phone groups your journal the same way."]
      }),
      known && !current && shown === null && h.p.class("ss-help").children(
        `Confirm ${named(basisOf(offer))} (this device's zone and your sleep hours from Settings) as the basis for all devices.`
      ),
      shown !== null && h.div.class("ss-preview").children(
        h.p.class("ss-preview-title").children("What changes"),
        h.ul.class("ss-preview-list").children(model.lines.map((line) => h.li.children(line)))
      ),
      model.error !== null && Notice(h, { tone: "error", alert: true, children: [model.error] }),
      !known && h.p.class("ss-help").children("This device did not name a time zone, so its zone cannot be confirmed. Times are still shown in local time."),
      h.div.class("ss-actions").children(
        known && !current && shown === null &&
          Button(h, { size: "sm", onPress: Message.ClickedPreview({ offer }), disabled: busy }).children("Preview regrouping"),
        shown !== null && Button(h, { size: "sm", variant: "primary", onPress: Message.ClickedAdopt({ offer: shown }), disabled: busy }).children(model.saving ? "Saving…" : "Use these hours and zone"),
        shown !== null && Button(h, { size: "sm", variant: "quiet", onPress: Message.ClickedCancel(), disabled: model.saving }).children("Cancel")
      )
    )
  }
}).pipe(Component.provide(Layer.merge(ReadZone.layer, AdoptSleepBasis.layer)))
