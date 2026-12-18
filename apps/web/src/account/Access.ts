import { Effect, Layer, Queue, Schema, Stream } from "effect"
import { Command, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Account, Auth } from "./Auth.ts"
import { journal } from "../../../../packages/database/browser/index.ts"
import { Binding, bindingKey, lockKey, parseBinding, parseLock } from "./Binding.ts"
import { checkDevices, clearRevoked, hasDevice, isRevoked, registerDevice } from "./Devices.ts"
import { cancelRequests } from "../review/Deferred.ts"
import {
  beginSignOut,
  bumpSignInEpoch,
  clearOutcome,
  endedOutcome,
  lastSessionOwner,
  noteOutcome,
  rememberSession,
  rememberSignedIn,
  retrySignOut
} from "./SignOutState.ts"

/** What the last session check established. */
export const SessionState = UiSchema.TaggedEnum({
  /** The server answered with a session. */
  Verified: {},
  /** The server has no session. The local binding keeps the journal eligible. */
  Ended: {},
  /** The server couldn't be reached. Nothing changed either way. */
  Unreachable: {}
})
export type SessionState = typeof SessionState.Type

export const AccessStatus = UiSchema.TaggedEnum({
  /** A quiet access check is running. Only a neutral surface is shown. */
  Checking: {},
  SignedOut: {},
  /** The journal on this phone may open for `ownerId`. */
  Open: {
    ownerId: Schema.String,
    /** Null when returning locally with no server session. */
    account: Schema.NullOr(Account),
    session: SessionState,
    /** A check is running behind the shield; the private tree stays mounted. */
    rechecking: Schema.Boolean
  }
})
export type AccessStatus = typeof AccessStatus.Type
export type OpenAccess = Extract<AccessStatus, { readonly _tag: "Open" }>

export const AccessMessage = UiSchema.TaggedEnum({
  RequestedSessionCheck: { shield: Schema.Boolean },
  ResolvedSession: { account: Schema.NullOr(Account), bound: Schema.NullOr(Schema.String) },
  FailedSessionCheck: { bound: Schema.NullOr(Schema.String) },
  SignedIn: { account: Account },
  RequestedSignOut: {},
  ResolvedSignOut: {},
  ChangedBinding: { ownerId: Schema.NullOr(Schema.String) },
  ChangedConnectivity: { online: Schema.Boolean },
  Resumed: {}
})

const AccessModel = Schema.Struct({
  status: AccessStatus,
  generation: Schema.Number,
  started: Schema.Boolean,
  /** An explicit sign-out holds. Only a fresh explicit login lifts it. */
  locked: Schema.Boolean,
  /** The generation whose session check is awaited, or null when none is. */
  checking: Schema.NullOr(Schema.Number)
})
type AccessModel = typeof AccessModel.Type

const openOf = (status: AccessStatus): OpenAccess | null => (status._tag === "Open" ? status : null)

const keepGeneration = (generation: number) => generation
const nextGeneration = (generation: number) => generation + 1

/** An answer is dropped when nobody awaits it, a sign-out holds, or the account changed while it was in flight. */
const dropped = ({ model }: { readonly model: AccessModel }): boolean =>
  model.checking === null || model.locked || model.checking !== model.generation

/** Whether the status still waits for a check to settle. */
const wantsCheck = (model: AccessModel): boolean => {
  const status = model.status
  return !model.locked && (status._tag === "Checking" || (status._tag === "Open" && status.rechecking))
}

class CheckSession extends Command.Service<CheckSession>()("somna/account/CheckSession", {
  success: AccessMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const auth = yield* Auth
    const binding = yield* Binding
    return () =>
      Effect.gen(function* () {
        // A lock or a removal waiting on the server is applied before anything
        // private is shown, whether this tab is signed in or not.
        yield* Effect.promise(checkDevices)
        // A sign-out the server has not confirmed is asked again in the background. The lock holds either way.
        yield* Effect.sync(() => { void retrySignOut() })
        // An explicit sign-out holds until a fresh explicit login: nothing is
        // asked of the network, and a session the server may still hold is not let in.
        if (binding.locked()) return AccessMessage.ResolvedSignOut()
        const settled = yield* auth.inspection.pipe(
          Effect.match({
            onSuccess: (found) => ({ verified: true as const, found }),
            onFailure: () => ({ verified: false as const })
          })
        )
        // Signed out in another tab while this check was in flight.
        if (binding.locked()) return AccessMessage.ResolvedSignOut()
        if (!settled.verified) return AccessMessage.FailedSessionCheck({ bound: binding.read() })
        const found = settled.found
        const account = found?.account ?? null
        // When the server says this session ends is what tells its expiry from an earlier end.
        if (found !== null) yield* Effect.sync(() => rememberSession(found.account.id, found.expiresAt, found.sessionId))
        if (account !== null && isRevoked(account.id)) {
          // Locked while signed out. A session the server still holds does not
          // reopen the journal; only a fresh explicit login does.
          if (binding.read() === account.id) {
            binding.lockBound()
            binding.announceLock()
            return AccessMessage.ResolvedSignOut()
          }
          return AccessMessage.ResolvedSession({ account: null, bound: binding.read() })
        }
        if (account !== null && !hasDevice(account.id)) {
          const owner = account.id
          const registered = yield* Effect.tryPromise(() => registerDevice(owner)).pipe(Effect.isSuccess)
          if (binding.locked()) return AccessMessage.ResolvedSignOut()
          if (!registered) return AccessMessage.FailedSessionCheck({ bound: binding.read() })
        }
        if (found === null) {
          const bound = binding.read()
          // No session for a journal this phone may still open: its time came,
          // or it was ended before. Each is named here, in its own words.
          const ended = binding.locked() || bound === null ? null : endedOutcome(bound)
          if (ended !== null) yield* Effect.sync(() => noteOutcome(ended))
          return AccessMessage.ResolvedSession({ account: null, bound })
        }
        return AccessMessage.ResolvedSession({ account, bound: binding.read() })
      })
  }))
}

class SignOut extends Command.Service<SignOut>()("somna/account/SignOut", {}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const binding = yield* Binding
    // The lock and the cleared binding reach the other tabs before any wait on the server.
    return () =>
      Effect.gen(function* () {
        // The lock, the cleared binding and the noted request all come first, on this phone alone.
        yield* Effect.sync(() => {
          const owner = binding.read()
          binding.lock()
          binding.clear()
          beginSignOut(owner ?? lastSessionOwner())
          if (owner) cancelRequests(owner)
        })
        // The lock holds whatever the server answers. Only its answer decides
        // whether ending the session is still outstanding.
        yield* Effect.all([Effect.promise(retrySignOut), Effect.promise(journal.close)], { concurrency: 2, discard: true })
      })
  }))
}

/** Binds this installation to an account, once a session has been verified. Lifts a sign-out lock. */
class Bind extends Command.Service<Bind>()("somna/account/Bind", { args: { accountId: Schema.String, explicit: Schema.Boolean } }) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const binding = yield* Binding
    return ({ accountId, explicit }) => Effect.sync(() => {
      if (explicit || !binding.locked()) binding.set(accountId)
      if (explicit) {
        // An explicit verified login also lifts a lock this device was told about, even if registering it failed.
        clearRevoked(accountId)
        // It is a new session: nothing asked of an older one applies to it,
        // and how the access before it ended is old news.
        bumpSignInEpoch()
        clearOutcome()
        rememberSignedIn(accountId)
      }
    })
  }))
}

class ReleaseJournal extends Command.Service<ReleaseJournal>()("somna/account/ReleaseJournal", {}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.promise(journal.close)))
}

// Another tab bound, rebound or unbound this installation, or signed out. A
// storage event reaches every tab but the one that made the change.
const watchBinding = Subscription.make("binding", [], () =>
    Stream.callback<string | null, never, Binding>(Effect.fnUntraced(function*(queue) {
      const binding = yield* Binding
      const listener = (event: StorageEvent) => {
        if (event.key === bindingKey || event.key === null) Queue.offerUnsafe(queue, parseBinding(event.newValue))
        else if (event.key === lockKey) Queue.offerUnsafe(queue, parseLock(event.newValue) ? null : binding.read())
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => window.addEventListener("storage", listener)),
        () => Effect.sync(() => window.removeEventListener("storage", listener))
      )
      yield* Effect.never
    })).pipe(Stream.provide(Binding.layer), Stream.map((ownerId) => AccessMessage.ChangedBinding({ ownerId }))))

/**
 * Who may use the journal on this phone. Hosted on the root: every private
 * view reads it. A launch checks the session once; an ordinary expired
 * session or a lost network keeps the eligible local client.
 *
 * An explicit sign-out locks the journal at once, before the server is asked,
 * in every tab. The lock survives a reload and only a fresh explicit login
 * lifts it. Entries on this phone are kept. Ending the session on the server
 * is asked separately: until the server confirms it, the request stays noted
 * on this phone and is asked again, never for a newer session.
 */
export const Access = Html.component({
  name: "Access",
  model: AccessModel,
  message: AccessMessage,
  shares: {
    value: ({ model }) => ({ status: model.status, generation: model.generation }),
    receives: ["SignedIn", "RequestedSignOut", "RequestedSessionCheck"]
  },
  restore: false
}).make({
  init: () => ({ status: AccessStatus.Checking(), generation: 0, started: false, locked: false, checking: null }),
  update: {
    RequestedSessionCheck: ($, { shield }) => {
      if (!$.model.started) {
        return $.evolve({ started: true, checking: $.model.generation }).run(CheckSession.make())
      }
      const open = openOf($.model.status)
      if (open === null || open.rechecking || $.model.locked) return $.model
      // With a shield the private tree stays mounted but hidden until this
      // check settles; without one the journal stays in view.
      if ($.model.checking !== null) return shield ? $.evolve({ status: AccessStatus.Open({ ...open, rechecking: true }) }) : $.model
      const settled = shield ? { status: AccessStatus.Open({ ...open, rechecking: true }) } : {}
      return $.evolve({ ...settled, checking: $.model.generation }).run(CheckSession.make())
    },
    ResolvedSession: ($, { account, bound }) => {
      const open = openOf($.model.status)
      if (dropped($)) {
        if ($.model.checking === null) return $.model
        // A sign-out holds, or the account changed while the answer was in
        // flight. A check the status still waits for restarts for the current scope.
        return wantsCheck($.model)
          ? $.evolve({ checking: $.model.generation }).run(CheckSession.make())
          : $.evolve({ checking: null })
      }
      if (account !== null) {
        const same = open !== null && open.ownerId === account.id
        const step = $.evolve({
          status: AccessStatus.Open({
            ownerId: account.id,
            account,
            session: SessionState.Verified(),
            rechecking: false
          }),
          generation: same ? keepGeneration : nextGeneration,
          checking: null
        }).run(Bind.make({ accountId: account.id, explicit: false }))
        return step
      }
      // No session. A bound installation keeps its local journal.
      if (bound !== null) {
        const same = open !== null && open.ownerId === bound
        return $.evolve({
          status: AccessStatus.Open({
            ownerId: bound,
            account: null,
            session: SessionState.Ended(),
            rechecking: false
          }),
          generation: same ? keepGeneration : nextGeneration,
          checking: null
        })
      }
      return open === null
        ? $.evolve({ status: AccessStatus.SignedOut(), checking: null })
        : $.evolve({ status: AccessStatus.SignedOut(), locked: true, generation: nextGeneration, checking: null })
    },
    FailedSessionCheck: ($, { bound }) => {
      const open = openOf($.model.status)
      if (dropped($)) {
        if ($.model.checking === null) return $.model
        return wantsCheck($.model)
          ? $.evolve({ checking: $.model.generation }).run(CheckSession.make())
          : $.evolve({ checking: null })
      }
      // Network loss alone cannot lock the journal.
      if (open !== null) {
        return $.evolve({
          status: AccessStatus.Open({ ...open, session: SessionState.Unreachable(), rechecking: false }),
          checking: null
        })
      }
      return bound === null
        ? $.evolve({ status: AccessStatus.SignedOut(), checking: null })
        : $.evolve({
            status: AccessStatus.Open({
              ownerId: bound,
              account: null,
              session: SessionState.Unreachable(),
              rechecking: false
            }),
            checking: null
          })
    },
    SignedIn: ($, { account }) => {
      const open = openOf($.model.status)
      const same = open !== null && open.ownerId === account.id
      // Only an explicit successful login lifts a sign-out lock. A later
      // sign-in creates a fresh scope with fresh caches.
      return $.evolve({
        status: AccessStatus.Open({
          ownerId: account.id,
          account,
          session: SessionState.Verified(),
          rechecking: false
        }),
        generation: same ? keepGeneration : nextGeneration,
        locked: false,
        checking: null
      }).run(Bind.make({ accountId: account.id, explicit: true }))
    },
    RequestedSignOut: ($) => {
      const open = openOf($.model.status)
      if (open === null && $.model.locked) return $.model
      // The journal locks now. The Command then locks every tab, and asks the server as best effort.
      return $.evolve({
        status: AccessStatus.SignedOut(),
        locked: true,
        generation: open === null ? keepGeneration : nextGeneration,
        checking: null
      }).run(SignOut.make())
    },
    ResolvedSignOut: ($) =>
      $.model.checking === null ? $.model :
        $.evolve({ status: AccessStatus.SignedOut(), locked: true, generation: nextGeneration, checking: null }).run(ReleaseJournal.make()),
    ChangedBinding: ($, { ownerId }) => {
      const open = openOf($.model.status)
      if (ownerId === null) {
        // Signed out elsewhere: no old account content stays on screen.
        if (open === null && $.model.locked) return $.model
        return $.evolve({
          status: AccessStatus.SignedOut(),
          locked: true,
          generation: open === null ? keepGeneration : nextGeneration,
          checking: null
        }).run(ReleaseJournal.make())
      }
      if (open !== null && ownerId === open.ownerId) return $.model
      // Another account on this installation, or a fresh login elsewhere that
      // lifted the lock: verify it before showing anything. Any check in
      // flight answered for the previous scope.
      if ($.model.checking !== null) {
        return $.evolve({ status: AccessStatus.Checking(), locked: false, generation: nextGeneration })
      }
      return $.evolve({
        status: AccessStatus.Checking(),
        locked: false,
        generation: nextGeneration,
        checking: $.model.generation + 1
      }).run(CheckSession.make())
    },
    ChangedConnectivity: ($, { online }) => {
      const open = openOf($.model.status)
      // A returning network never lifts a sign-out lock, and the journal stays in view.
      if (!online || open === null || open.rechecking || open.session._tag === "Verified") return $.model
      if ($.model.checking !== null) return $.model
      return $.evolve({ checking: $.model.generation }).run(CheckSession.make())
    },
    // Back from the background: recheck behind a shield before revealing data.
    Resumed: ($) => {
      const open = openOf($.model.status)
      if (open === null || open.rechecking) return $.model
      if ($.model.checking !== null) return $.evolve({ status: AccessStatus.Open({ ...open, rechecking: true }) })
      return $.evolve({ status: AccessStatus.Open({ ...open, rechecking: true }), checking: $.model.generation }).run(CheckSession.make())
    }
  },
  subscriptions: () => [
    Subscription.make("launch", Stream.make(AccessMessage.RequestedSessionCheck({ shield: true }))),
    HtmlSubscription.onVisibility((visible) => (visible ? AccessMessage.Resumed() : undefined)),
    HtmlSubscription.onConnectivity((online) => AccessMessage.ChangedConnectivity({ online })),
    watchBinding
  ]
})

// A hosted provider carries no Layers of its own: the root lists this Layer
// beside `Access`, so its Commands resolve where the provider is hosted.
export const accessLayers = Layer.mergeAll(
  CheckSession.layer, SignOut.layer, Bind.layer, ReleaseJournal.layer
).pipe(Layer.provide([Binding.layer, Auth.layer]))
