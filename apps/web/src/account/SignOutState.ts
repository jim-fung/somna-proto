import { Effect, Layer, Option, Schema, Stream } from "effect"
import type { View } from "effect/ui"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button } from "../../../../packages/ui/src/Moonlight.ts"
import { Auth, type SessionInfo } from "./Auth.ts"
import { closureOwners, revokedOwners } from "./Devices.ts"

/**
 * What became of a sign-out. The journal on this phone locks at once, on its
 * own. Ending the session on the server is a second step that can fail or be
 * cut off: until the server confirms it, the request is kept here, across
 * reloads, and asked again.
 *
 * A retry never touches a newer session. It is dropped as soon as anyone
 * signs in on this phone after the request, and it leaves alone a session
 * that belongs to another account. Nothing here holds a token or a password.
 */

const PENDING_KEY = "somna.signout.v1"
const OUTCOME_KEY = "somna.access.v1"
const SESSION_KEY = "somna.session.v1"
const EPOCH_KEY = "somna.signin.v1"
const DEVICE_PREFIX = "somna.device.v1:"
export const signOutEvent = "somna:signout-updated"

/** A sign-out the server has not confirmed. `ownerId` is the account it was asked for, when known. */
const Pending = Schema.Struct({ ownerId: Schema.NullOr(Schema.String), sessionId: Schema.NullOr(Schema.String), epoch: Schema.Number, at: Schema.Number })
type Pending = typeof Pending.Type

/** How access ended. Each is a different thing, and each has its own words. */
export const OutcomeKind = Schema.Literals(["signedOut", "superseded", "unavailable", "expired", "ended"])
export type OutcomeKind = typeof OutcomeKind.Type

const Outcome = Schema.Struct({ kind: OutcomeKind, at: Schema.Number })
type Outcome = typeof Outcome.Type

/** The last session the server confirmed here, to tell its expiry from an earlier end. */
const LastSession = Schema.Struct({ ownerId: Schema.String, sessionId: Schema.String, expiresAt: Schema.NullOr(Schema.Number) })

const readJson = (key: string): unknown => {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? null : JSON.parse(raw)
  } catch {
    return null
  }
}

/** A stored value as its schema reads it; null when it is absent or unreadable. */
const decodeOr = <A>(parsed: Option.Option<A>): A | null => (Option.isSome(parsed) ? parsed.value : null)

const write = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage refused: this holds for this page only.
  }
}

const remove = (key: string): void => {
  try {
    localStorage.removeItem(key)
  } catch {
    // Nothing to remove.
  }
}

/** Tells this window; the others hear the storage change. */
const announce = (): void => {
  try {
    window.dispatchEvent(new Event(signOutEvent))
  } catch {
    // Nothing listens.
  }
}

/** Keys whose change in another tab can change what the notice says. */
const isSignOutKey = (key: string | null): boolean =>
  key === null || key === PENDING_KEY || key === OUTCOME_KEY || key.startsWith(DEVICE_PREFIX)

export const readPending = (): Pending | null => decodeOr(Schema.decodeUnknownOption(Pending)(readJson(PENDING_KEY)))
export const readOutcome = (): Outcome | null => decodeOr(Schema.decodeUnknownOption(Outcome)(readJson(OUTCOME_KEY)))
const readLastSession = (): typeof LastSession.Type | null =>
  decodeOr(Schema.decodeUnknownOption(LastSession)(readJson(SESSION_KEY)))

/** Counts the explicit sign-ins on this phone. A sign-out asked before one never applies after it. */
export const signInEpoch = (): number => {
  const value = readJson(EPOCH_KEY)
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

export const bumpSignInEpoch = (): void => write(EPOCH_KEY, signInEpoch() + 1)

export const lastSessionOwner = (): string | null => readLastSession()?.ownerId ?? null

export const rememberSession = (ownerId: string, expiresAt: number | null, sessionId: string): void =>
  write(SESSION_KEY, { ownerId, expiresAt, sessionId })

/** A fresh verified login: this is the account a later sign-out is about. Its session's end is not known yet. */
export const rememberSignedIn = (ownerId: string): void => {
  if (readLastSession()?.ownerId !== ownerId) remove(SESSION_KEY)
  if (readPending()) finishSignOut("superseded")
}

/** Notes a sign-out the server has not confirmed yet. */
export const beginSignOut = (ownerId: string | null): void => {
  const last = readLastSession()
  write(PENDING_KEY, { ownerId, sessionId: last?.ownerId === ownerId ? last.sessionId : null, epoch: signInEpoch(), at: Date.now() })
  announce()
}

/** The request is settled: nothing is pending, and `kind` says how it ended. */
export const finishSignOut = (kind: "signedOut" | "superseded" | "unavailable"): void => {
  remove(PENDING_KEY)
  write(OUTCOME_KEY, { kind, at: Date.now() })
  announce()
}

/** Records how access ended, unless a sign-out is still waiting on the server. */
export const noteOutcome = (kind: OutcomeKind): void => {
  if (readPending() !== null) return
  write(OUTCOME_KEY, { kind, at: Date.now() })
  announce()
}

export const dismissOutcome = (): void => {
  remove(OUTCOME_KEY)
  announce()
}

/** A fresh login says nothing about how the last access ended. */
export const clearOutcome = (): void => remove(OUTCOME_KEY)

/**
 * Why the server holds no session for a journal this phone may still open:
 * the session's time had come, or it was ended before then. Null when that
 * is not known.
 */
export const endedOutcome = (ownerId: string): OutcomeKind | null => {
  const last = readLastSession()
  if (last === null || last.ownerId !== ownerId || last.expiresAt === null) return null
  return last.expiresAt !== null && last.expiresAt > Date.now() ? "ended" : "expired"
}

const call = <A>(effect: Effect.Effect<A, unknown, Auth>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(Auth.layer)))

let running: Promise<void> | null = null

const attempt = async (): Promise<void> => {
  const pending = readPending()
  if (pending === null) return
  // A sign-in since the request replaced the session. It is not ours to end.
  if (signInEpoch() !== pending.epoch) return finishSignOut("superseded")
  // Offline nothing can be confirmed. The request waits; the lock holds.
  if (!navigator.onLine) return
  let found: SessionInfo | null
  try {
    found = await call(Auth.use((auth) => auth.inspection))
  } catch {
    return
  }
  // Another request, or a settle, came in while the server answered.
  const current = readPending()
  if (current === null || current.at !== pending.at) return
  // No session is left in this browser: there is nothing more to end.
  if (found === null) return finishSignOut("unavailable")
  if (!found.sessionId || signInEpoch() !== pending.epoch || (pending.sessionId && pending.sessionId !== found.sessionId)) return finishSignOut("superseded")
  if (pending.ownerId !== null && found.account.id !== pending.ownerId) return finishSignOut("superseded")
  try {
    await call(Auth.use((auth) => auth.endSession(found.sessionId)))
  } catch {
    return
  }
  const latest = readPending()
  if (latest !== null && latest.at === pending.at) finishSignOut("signedOut")
}

/** Asks the server again to end the session a sign-out named, if it is still the one this phone holds. */
export const retrySignOut = (): Promise<void> => {
  if (running !== null) return running
  running = attempt()
    .catch(() => undefined)
    .finally(() => {
      running = null
    })
  return running
}

type M = typeof NoticeMessage.Type

/** What the notice shows, read from this phone. */
const readEffect: Effect.Effect<M, never> = Effect.sync(() => {
  const pending = readPending()
  // A device lock that belongs to a deletion is reported by the deletion notice, not here.
  return NoticeMessage.Read({
    pending,
    outcome: readOutcome(),
    locked: revokedOwners().some((ownerId) => !closureOwners().includes(ownerId))
  })
})

const NoticeModel = Schema.Struct({
  pending: Schema.NullOr(Pending),
  outcome: Schema.NullOr(Outcome),
  locked: Schema.Boolean,
  retrying: Schema.Boolean
})

const NoticeMessage = UiSchema.TaggedEnum({
  Read: { pending: Schema.NullOr(Pending), outcome: Schema.NullOr(Outcome), locked: Schema.Boolean },
  ClickedRetry: {},
  ClickedDismiss: {}
})

export class ReadSignOut extends Command.Service<ReadSignOut>()("somna/account/ReadSignOut", { success: NoticeMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(() => readEffect))
}

/** Asks the server again, then reads what is true now. */
export class RetrySignOut extends Command.Service<RetrySignOut>()("somna/account/RetrySignOut", { success: NoticeMessage }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.flatMap(Effect.promise(retrySignOut), () => readEffect)))
}

/** Forgets how access ended. A request still waiting on the server is kept. */
export class DismissOutcome extends Command.Service<DismissOutcome>()("somna/account/DismissOutcome", {}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sync(dismissOutcome)))
}

const card = (
  h: Html.H<M>,
  title: string,
  text: string,
  extra: ReadonlyArray<View.Content<M>> = []
): View.Content<M> =>
  h.section.class("settings-group", "signout-notice").attr("role", "status").children(
    h.h2.class("settings-title").children(title),
    h.p.class("settings-help").children(text),
    ...extra
  )

/**
 * The word on how access ended, each reason in its own words: a sign-out the
 * server has not confirmed, a completed sign-out, one that a newer sign-in
 * overtook, a lock asked from the account's devices, a sign-in that ran its
 * course, or a session ended before its time. Clearing and account deletion
 * have their own notice. With nothing to report it shows nothing.
 */
export const SignOutNotice = Html.component({
  name: "SignOutNotice",
  model: NoticeModel,
  message: NoticeMessage,
  restore: false
}).make({
  init: () => ({ pending: null, outcome: null, locked: false, retrying: false }),
  update: {
    Read: ($, state) => ({ pending: state.pending, outcome: state.outcome, locked: state.locked, retrying: false }),
    ClickedRetry: ($) =>
      $.model.pending === null || $.model.retrying ? $.model : $.evolve({ retrying: true }).run(RetrySignOut.make()),
    ClickedDismiss: ($) => ($.model.outcome === null || $.model.pending !== null ? $.model : $.run(DismissOutcome.make()))
  },
  subscriptions: () => [
    Subscription.make("read", Stream.fromEffect(readEffect)),
    Subscription.make("online", Stream.fromEventListener(window, "online").pipe(
      Stream.mapEffect(() => Effect.flatMap(Effect.promise(retrySignOut), () => readEffect)))),
    Subscription.make("here", Stream.fromEventListener(window, signOutEvent).pipe(Stream.mapEffect(() => readEffect))),
    Subscription.make("other-tab", Stream.fromEventListener<StorageEvent>(window, "storage").pipe(
      Stream.filter((event) => isSignOutKey(event.key)),
      Stream.mapEffect(() => readEffect)
    ))
  ],
  view: (h, model) => {
    const dismiss = Button(h, { size: "sm", variant: "quiet", onPress: NoticeMessage.ClickedDismiss() }).children("Dismiss")
    if (model.pending !== null) {
      return card(
        h,
        "Signed out here · Server confirmation pending",
        "Your journal is locked here. The server has not confirmed ending the session. Somna asks again whenever it is online.",
        [
          Button(h, {
            size: "sm",
            variant: "tonal",
            onPress: NoticeMessage.ClickedRetry(),
            disabled: model.retrying
          }).children(model.retrying ? "Asking the server…" : "Ask the server now")
        ]
      )
    }
    const outcome = model.outcome
    if (outcome !== null) {
      switch (outcome.kind) {
        case "unavailable":
          return card(h, "Signed out on this phone", "There is no active session here. The earlier request could not be confirmed. Check Devices from another signed-in phone.", [dismiss])
        case "signedOut":
          return card(h, "Signed out", "This phone is locked and the server has ended the session.", [dismiss])
        case "superseded":
          return card(
            h,
            "An earlier sign-out is not confirmed",
            "A newer sign-in replaced that session before the server ended it, so it cannot be ended from this phone. It ends on the server by itself.",
            [dismiss]
          )
        case "expired":
          return card(h, "Sign-in expired", "Entries stay on this phone. Sign in again to sync.", [dismiss])
        case "ended":
          return card(
            h,
            "Session ended early",
            "It was ended before it expired, for example by a password reset or a sign-out on another device. Entries stay on this phone.",
            [dismiss]
          )
      }
    }
    if (model.locked) {
      return card(
        h,
        "This phone is locked",
        "It was locked from your account's devices. Sign in to use it again. Entries stay on this phone."
      )
    }
    return h.span.attr("hidden", "")
  }
}).pipe(Component.provide(Layer.mergeAll(ReadSignOut.layer, RetrySignOut.layer, DismissOutcome.layer)))

export { isSignOutKey }
