import { Schema } from "effect"

/** The same freshness window governs in-app cues, push TTL and display. */
export const DUE_WINDOW_MS = 90_000

/** How far ahead private Web Push is booked. */
export const SCHEDULE_HORIZON_MS = 8 * 86_400_000

/** The most times one installation may have booked; above this the caller must show an error. */
export const SCHEDULE_LIMIT = 512

export const ReminderSubscription = Schema.Struct({
  endpoint: Schema.String.check(Schema.isBetweenLength(12, 2048)),
  keys: Schema.Struct({
    p256dh: Schema.String.check(Schema.isPattern(/^[\w-]{87}$/)),
    auth: Schema.String.check(Schema.isPattern(/^[\w-]{22}$/))
  })
})
export type ReminderSubscription = typeof ReminderSubscription.Type

// One random channel per schedule. No account, technique, dream or text
// is needed to validate a notification on the device.
export const ReminderWindow = Schema.Struct({
  channel: Schema.String.check(Schema.isUUID()),
  times: Schema.Array(Schema.Natural).check(Schema.isMaxLength(SCHEDULE_LIMIT))
})
export type ReminderWindow = typeof ReminderWindow.Type
export const ReminderBooking = Schema.Struct({ ...ReminderWindow.fields, subscription: ReminderSubscription })
export type ReminderBooking = typeof ReminderBooking.Type

export const ReminderReply = Schema.Struct({
  publicKey: Schema.NullOr(Schema.String),
  revision: Schema.Natural,
  channel: Schema.NullOr(Schema.String),
  until: Schema.NullOr(Schema.Natural),
  failed: Schema.Boolean
})
export type ReminderReply = typeof ReminderReply.Type
