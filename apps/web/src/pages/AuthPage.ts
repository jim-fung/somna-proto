import { Effect, Layer, Redacted, Schema, Stream } from "effect"
import { Command, Component, Head, Query, Router, Subscription, UiSchema } from "effect/ui"
import { AsyncResult } from "effect/reactivity"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Landscape, Notice, Reflection, Sheet, TextField, Theme } from "../../../../packages/ui/src/index.ts"
import { Access, AccessMessage } from "../account/Access.ts"
import {
  Account,
  Auth,
  AuthReason,
  AuthRejected,
  AuthUnreachable,
  NEW_PASSWORD_MIN,
  PASSWORD_MAX,
  PASSWORD_MIN
} from "../account/Auth.ts"
import { closureRequests, isRequestKey, registerDevice, requestEvent } from "../account/Devices.ts"
import { CleanupNotice } from "../account/CleanupNotice.ts"
import { DismissOutcome, ReadSignOut, RetrySignOut, SignOutNotice, rememberSession } from "../account/SignOutState.ts"
import { isHomeScreen } from "../install/OfflineStatus.ts"
import { AppRoute } from "../routes.ts"

const Step = UiSchema.TaggedEnum({
  SignIn: {},
  SignUp: {},
  /** A six-digit code has been sent and is read here. */
  Verify: {},
  /** The address a reset code goes to. */
  ResetAddress: {},
  /** The reset code and the new password. */
  ResetCode: {}
})

const Secret = Schema.Redacted(Schema.String)

const Failure = Schema.Literals([...AuthReason.literals, "unreachable"])
type Failure = typeof Failure.Type

/** What a step explains in its quiet line. */
const Info = Schema.Literals(["unverified", "codeSent", "passwordReset"])

type Kids = View.Children<typeof AuthPageMessage.Type, never>

const Phone = Schema.Literals(["android", "iphone"])
const AuthPageModel = Schema.Struct({
  paused: Schema.Boolean,
  launch: Schema.NullOr(Schema.Literals(["choose", ...Phone.literals, "installed"])),
  step: Step,
  email: Schema.String,
  password: Secret,
  code: Secret,
  newPassword: Secret,
  submitting: Schema.Boolean,
  /** A submit was tried, so field problems are shown. */
  tried: Schema.Boolean,
  error: Schema.NullOr(Failure),
  info: Schema.NullOr(Info),
  /** Signed in with another account than the journal on this phone: asked before switching. */
  switching: Schema.NullOr(Account)
})
type AuthPageModel = typeof AuthPageModel.Type

const empty = Redacted.make("")

const blank = (step: typeof Step.Type, email: string): AuthPageModel => ({
  step,
  launch: null,
  paused: false,
  email,
  password: empty,
  code: empty,
  newPassword: empty,
  submitting: false,
  tried: false,
  error: null,
  info: null,
  switching: null
})

export const AuthPageMessage = UiSchema.TaggedEnum({
  PauseChanged: { paused: Schema.Boolean },
  ChosePhone: { phone: Phone },
  ContinuedInBrowser: {},
  UpdatedEmail: { email: Schema.String },
  UpdatedPassword: { password: Secret },
  UpdatedCode: { code: Secret },
  UpdatedNewPassword: { password: Secret },
  Submitted: {},
  ClickedSignUp: {},
  ClickedSignIn: {},
  ClickedForgotPassword: {},
  ClickedResendCode: {},
  ClickedChangeEmail: {},
  Entered: { account: Account },
  Refused: { reason: AuthReason },
  Unreachable: {},
  CodeSent: {},
  Verified: {},
  PasswordReset: {},
  ConfirmedSwitch: {},
  CancelledSwitch: {}
})

const emailError = (email: string): string | null =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? null : "Enter an email address."

const passwordError = (password: Redacted.Redacted<string>, minimum: number): string | null => {
  const length = Redacted.value(password).length
  return length < minimum
    ? `Use at least ${minimum} characters.`
    : length > PASSWORD_MAX
    ? `Use at most ${PASSWORD_MAX} characters.`
    : null
}

/** Six decimal digits, leading zeros included. */
const codeError = (code: Redacted.Redacted<string>): string | null =>
  /^\d{6}$/.test(Redacted.value(code)) ? null : "Enter the six digits from the email."

const describeError = (reason: Failure): string => {
  switch (reason) {
    case "credentials":
      return "That email and password don't match."
    case "exists":
      return "An account with this email already exists. Sign in instead."
    case "code":
      return "That code isn't right or has expired. Use the newest email, or resend the code."
    case "cooldown":
      return "Use your latest code or wait 30 seconds after requesting it before trying again."
    case "rateLimited":
      return "Too many tries. Wait a few minutes, then try again."
    case "delivery":
      return "The code couldn't be sent. Try again in a moment."
    case "invalid":
      return "Check the details and try again."
    case "unreachable":
      return "Couldn't reach the account service. Check your connection and try again."
    default:
      return "The account service couldn't complete that. Try again."
  }
}

/** Session, then the account check, then this phone registered as a device. Only then does a journal open. */
const enterJournal = (auth: Auth["Service"], expected: Account): Effect.Effect<Account, AuthRejected | AuthUnreachable> =>
  auth.account.pipe(
    Effect.flatMap((current) =>
      current !== null && current.id === expected.id ? Effect.succeed(expected) : Effect.fail(new AuthUnreachable())
    ),
    Effect.tap(account => auth.inspection.pipe(Effect.flatMap(found =>
      found?.account.id === account.id && found.sessionId
        ? Effect.sync(() => rememberSession(account.id, found.expiresAt, found.sessionId))
        : Effect.fail(new AuthUnreachable())))),
    Effect.tap(account => Effect.tryPromise({
      try: () => registerDevice(account.id),
      catch: () => new AuthUnreachable()
    }).pipe(Effect.tapError(() => auth.signOut)))
  )

const refused = (error: AuthRejected | AuthUnreachable): typeof AuthPageMessage.Type =>
  "reason" in error ? AuthPageMessage.Refused({ reason: error.reason }) : AuthPageMessage.Unreachable()

class SubmitAuth extends Command.Service<SubmitAuth>()("somna/account/Submit", {
  args: { step: Step, email: Schema.String, password: Secret, code: Secret, newPassword: Secret },
  success: AuthPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const auth = yield* Auth
    return ({ step, email, password, code, newPassword }) => {
      switch (step._tag) {
        case "SignUp":
          // Better Auth needs a display name. Somna asks only for email and password.
          return auth.signUp({ name: "Dreamer", email, password }).pipe(
            Effect.match({ onSuccess: () => AuthPageMessage.CodeSent(), onFailure: refused })
          )
        case "SignIn":
          return auth.signIn({ email, password }).pipe(
            Effect.flatMap((expected) => enterJournal(auth, expected)),
            Effect.match({ onSuccess: (account) => AuthPageMessage.Entered({ account }), onFailure: refused })
          )
        case "ResetAddress":
          return auth.sendCode({ email, purpose: "reset" }).pipe(
            Effect.match({ onSuccess: () => AuthPageMessage.CodeSent(), onFailure: refused })
          )
        case "ResetCode":
          return auth.reset({ email, code, newPassword }).pipe(
            Effect.match({ onSuccess: () => AuthPageMessage.PasswordReset(), onFailure: refused })
          )
        default:
          return auth.verify({ email, code }).pipe(
            Effect.match({ onSuccess: () => AuthPageMessage.Verified(), onFailure: refused })
          )
      }
    }
  }))
}

/** A new code, which replaces the one before it. */
class ResendCode extends Command.Service<ResendCode>()("somna/account/Resend", {
  args: { email: Schema.String, purpose: Schema.Literals(["verify", "reset"]) },
  success: AuthPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const auth = yield* Auth
    return ({ email, purpose }) =>
      auth.sendCode({ email, purpose }).pipe(
        Effect.match({ onSuccess: () => AuthPageMessage.CodeSent(), onFailure: refused })
      )
  }))
}

/** Ends a session that was not used, leaving this phone's own journal and binding as they were. */
class EndSession extends Command.Service<EndSession>()("somna/account/EndSession", {}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const auth = yield* Auth
    return () => auth.signOut.pipe(Effect.catch(() => Effect.void))
  }))
}

const Delivery = Schema.Struct({ mail: Schema.Literals(["local", "email", "unavailable"]) })
class CodeDelivery extends Query.Service<CodeDelivery>()("somna/account/CodeDelivery", {
  args: {}, success: Delivery, error: Schema.Literal("unknown"), staleTime: "30 seconds"
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.tryPromise({
    try: async signal => {
      const response = await fetch("/api/status", { signal, credentials: "omit", cache: "no-store", mode: "same-origin" })
      return Schema.decodeUnknownSync(Delivery)(await response.json())
    }, catch: () => "unknown" as const
  })))
}

const AuthPageDef = Html.component({
  name: "AuthPage",
  props: Schema.Struct({ theme: Theme, resume: Schema.Boolean, redirect: Schema.Boolean }),
  model: AuthPageModel,
  message: AuthPageMessage,
  reads: { access: Access },
  queries: { delivery: { query: CodeDelivery, args: () => ({}) } },
  restore: false
})

type HandOver = Component.Update<
  AuthPageModel,
  typeof AuthPageMessage.Type,
  never,
  { readonly theme: Theme; readonly resume: boolean; readonly redirect: boolean }
>

// Hands the verified account to the access provider, which binds this phone and opens its journal.
const handOver = ($: HandOver, account: Account) => {
  const opened = $.set(blank(Step.SignIn(), "")).send(Access, AccessMessage.SignedIn({ account }))
  return $.props.redirect ? opened.run(Router.navigable(AppRoute).Logbook.replace().pipe(Command.asNoop)) : opened
}

/**
 * Sign in, create an account, verify an address and reset a password.
 * Secrets are `Redacted` throughout and reach only request bodies; no code
 * or address ever enters a URL. A journal opens only for a verified account
 * that has signed in.
 */
export const AuthPage = AuthPageDef.make({
  init: $ => ({
    ...blank(Step.SignIn(), ""),
    launch: $.props.resume || $.props.redirect ? null : isHomeScreen() ? "installed" : "choose"
  }),
  update: {
    PauseChanged: ($, { paused }) => $.evolve({ paused }),
    ChosePhone: ($, { phone }) => $.evolve({ launch: phone }),
    ContinuedInBrowser: $ => $.evolve({ launch: null }),
    UpdatedEmail: ($, { email }) => $.evolve({ email, error: null }),
    UpdatedPassword: ($, { password }) => $.evolve({ password, error: null }),
    UpdatedCode: ($, { code }) => $.evolve({ code, error: null }),
    UpdatedNewPassword: ($, { password }) => $.evolve({ newPassword: password, error: null }),
    Submitted: ($) => {
      if ($.model.submitting) return $.model
      const email = $.model.email.trim()
      const password = $.model.password
      let problem: string | null
      switch ($.model.step._tag) {
        case "SignIn":
          problem = emailError(email) ?? passwordError(password, PASSWORD_MIN)
          break
        case "SignUp":
          problem = emailError(email) ?? passwordError(password, NEW_PASSWORD_MIN)
          break
        case "Verify":
          problem = codeError($.model.code)
          break
        case "ResetAddress":
          problem = emailError(email)
          break
        default:
          problem = codeError($.model.code) ?? passwordError($.model.newPassword, NEW_PASSWORD_MIN)
      }
      if (problem !== null) return $.evolve({ tried: true, error: null })
      return $.evolve({ tried: false, submitting: true, error: null, info: null }).run(
        SubmitAuth.make({
          step: $.model.step,
          email,
          password,
          code: $.model.code,
          newPassword: $.model.newPassword
        })
      )
    },
    ClickedSignUp: ($) => ($.model.submitting ? $.model : blank(Step.SignUp(), $.model.email)),
    ClickedSignIn: ($) => ($.model.submitting ? $.model : blank(Step.SignIn(), $.model.email)),
    ClickedForgotPassword: ($) => ($.model.submitting ? $.model : blank(Step.ResetAddress(), $.model.email)),
    // Resending supersedes the earlier code after a cooldown.
    ClickedResendCode: ($) =>
      $.model.submitting || ($.model.step._tag !== "Verify" && $.model.step._tag !== "ResetCode")
        ? $.model
        : $.evolve({ submitting: true, error: null, info: null }).run(
            ResendCode.make({
              email: $.model.email.trim(),
              purpose: $.model.step._tag === "ResetCode" ? "reset" : "verify"
            })
          ),
    // The address was wrong: go back and sign up, or ask, again with the right one.
    ClickedChangeEmail: ($) =>
      $.model.submitting
        ? $.model
        : blank($.model.step._tag === "ResetCode" ? Step.ResetAddress() : Step.SignUp(), $.model.email),
    Entered: ($, { account }) => {
      const open = $.reads.access.status
      // Resuming another account's journal is a choice, not an accident.
      if ($.props.resume && open._tag === "Open" && open.ownerId !== account.id) {
        return $.evolve({ submitting: false, switching: account })
      }
      return handOver($, account)
    },
    Refused: ($, { reason }) =>
      reason === "unverified"
        // Right password, unverified address: the code is entered next. The password stays for the sign-in after it.
        ? $.evolve({ step: Step.Verify(), submitting: false, error: null, info: "unverified", tried: false })
        : $.evolve({
            submitting: false,
            error: reason,
            // A refused password is cleared before the next try.
            password: reason === "credentials" ? empty : $.model.password
          }),
    Unreachable: ($) => $.evolve({ submitting: false, error: "unreachable" }),
    CodeSent: ($) =>
      $.evolve({
        step: $.model.step._tag === "SignUp"
          ? Step.Verify()
          : $.model.step._tag === "ResetAddress"
          ? Step.ResetCode()
          : $.model.step,
        submitting: false,
        error: null,
        info: "codeSent",
        tried: false,
        code: empty
      }),
    // Verified: the sign-in that opens the journal follows at once, with the password already typed.
    Verified: ($) =>
      $.set({ ...$.model, step: Step.SignIn(), info: null, error: null, tried: false, submitting: true }).run(
        SubmitAuth.make({
          step: Step.SignIn(),
          email: $.model.email.trim(),
          password: $.model.password,
          code: empty,
          newPassword: empty
        })
      ),
    // A reset ends every old password: a fresh sign-in follows, so no password is kept.
    PasswordReset: ($) => ({ ...blank(Step.SignIn(), $.model.email), info: "passwordReset" }),
    ConfirmedSwitch: ($) => {
      const account = $.model.switching
      return account === null ? $.model : handOver($, account)
    },
    CancelledSwitch: ($) =>
      $.model.switching === null ? $.model : $.set(blank(Step.SignIn(), "")).run(EndSession.make())
  },
  subscriptions: () => [
    Subscription.make("closure", Stream.mergeAll([
      Stream.make(null), Stream.fromEventListener(window, requestEvent),
      Stream.fromEventListener<StorageEvent>(window, "storage").pipe(Stream.filter(e => isRequestKey(e.key)))
    ], { concurrency: "unbounded" }).pipe(
      Stream.map(() => AuthPageMessage.PauseChanged({ paused: closureRequests().length > 0 }))))
  ],
  head: ({ props, model }) => [Head.title(props.theme === "midnight" || model.launch ? "Somna" : "Sign in")],
  view: (h, model) => {
    const step = model.step._tag
    const busy = model.submitting
    const address = model.email.trim()

    if (model.paused) return h.div.class("page page-auth").children(
      h.div.class("auth-card").children(h.div.class("auth-body").children(CleanupNotice(h, {}))))
    const hero = !h.props.resume && h.div.class("auth-hero").children(
      Landscape(h, h.props.theme),
      Reflection(h, { class: "auth-mark" }),
      h.span.class("wordmark").children("Somna")
    )
    // A home-screen launch, account lock or explicit sign-in skips the public guide.
    if (model.launch && model.launch !== "installed" && h.reads.access.generation === 0 && !h.props.redirect && !h.props.resume) {
      const android = model.launch === "android"
      return h.div.class("page page-auth").children(
        h.div.class("auth-card").children(hero,
          h.div.class("auth-body").children(
            CleanupNotice(h, {}),
            SignOutNotice(h, {}),
            h.h1.class("auth-title").children("Install Somna"),
            h.p.class("auth-sub").children("Keep your dream journal a tap away. Choose your phone to see how to install it."),
            h.div.class("capture-actions").children(
              Button(h, { variant: android ? "primary" : "tonal", onPress: AuthPageMessage.ChosePhone({ phone: "android" }) })
                .attr("aria-pressed", android ? "true" : "false").children("Android"),
              Button(h, { variant: model.launch === "iphone" ? "primary" : "tonal", onPress: AuthPageMessage.ChosePhone({ phone: "iphone" }) })
                .attr("aria-pressed", model.launch === "iphone" ? "true" : "false").children("iPhone")
            ),
            model.launch !== "choose" && h.div.class("auth-form").attr("role", "status").children(
              h.h2.class("settings-title").children(android ? "Chrome on Android" : "Safari on iPhone"),
              h.ol.class("help-steps").children(
                h.li.children(android ? "Open this page in Chrome." : "Open this page in Safari."),
                h.li.children(android
                  ? "Open the browser menu. Choose Install app or Add to Home screen, then confirm."
                  : "Tap Share, then Add to Home Screen. Leave Open as Web App on if shown, then tap Add."),
                h.li.children("Launch Somna from the new icon and sign in online."),
                h.li.children("In Settings, check Offline access for both app files and journal storage.")
              ),
              h.p.class("auth-fine").children("Missing an option? Open this page outside the chat or social app. Keep your browser data intact.")
            ),
            Button(h, { variant: "ghost", onPress: AuthPageMessage.ContinuedInBrowser() }).children("Continue in browser"),
            h.a.class("quiet-link").attr("href", AppRoute.Help.href()).children("Privacy, account and install help")
          )
        )
      )
    }

    const field = (options: Parameters<typeof TextField<typeof AuthPageMessage.Type>>[1]) => TextField(h, options)

    const emailField = (autocomplete: string) =>
      field({
        key: "email",
        label: "Email",
        value: model.email,
        error: model.tried ? emailError(address) : null,
        onUpdate: (email) => AuthPageMessage.UpdatedEmail({ email }),
        type: "email",
        name: "email",
        autocomplete,
        inputmode: "email",
        autocapitalize: "none",
        spellcheck: false,
        disabled: busy
      })
    // No `name` on a secret: the form never reports what was typed there.
    const passwordField = (key: string, label: string, value: Redacted.Redacted<string>, update: (password: Redacted.Redacted<string>) => typeof AuthPageMessage.Type, autocomplete: string, minimum: number) =>
      field({
        key,
        label,
        value: Redacted.value(value),
        error: model.tried ? passwordError(value, minimum) : null,
        onUpdate: (password) => update(Redacted.make(password)),
        type: "password",
        autocomplete,
        disabled: busy
      })
    const codeField = () =>
      h.div.class("ac-code").children(
        field({
          key: "code",
          label: "Six-digit code",
          value: Redacted.value(model.code),
          error: model.tried ? codeError(model.code) : null,
          onUpdate: (code) => AuthPageMessage.UpdatedCode({ code: Redacted.make(code) }),
          inputmode: "numeric",
          autocomplete: "one-time-code",
          placeholder: "000000",
          maxlength: 6,
          disabled: busy
        })
      )
    const submit = (label: string) =>
      Button(h, {
        type: "submit",
        variant: "primary",
        size: "lg",
        class: "mn-wide",
        disabled: busy,
        focusableWhenDisabled: true
      }).children(busy ? "One moment…" : label)
    const quiet = (label: string, onPress: typeof AuthPageMessage.Type) =>
      Button(h, { variant: "quiet", size: "sm", disabled: busy, onPress }).children(label)
    const form = (...children: Kids) =>
      h.form.attr("novalidate", "").class("auth-form").on("submit", AuthPageMessage.Submitted()).children(children)

    const links: Kids = (() => {
      switch (step) {
        case "SignIn":
          return [quiet("Forgot password?", AuthPageMessage.ClickedForgotPassword())]
        case "Verify":
        case "ResetCode":
          return [
            quiet("Resend code", AuthPageMessage.ClickedResendCode()),
            quiet("Wrong email address?", AuthPageMessage.ClickedChangeEmail())
          ]
        default:
          return []
      }
    })()

    const body = (() => {
      switch (step) {
        case "SignUp":
          return form(
            emailField("email"),
            passwordField("password", "Choose a password", model.password, (password) => AuthPageMessage.UpdatedPassword({ password }), "new-password", NEW_PASSWORD_MIN),
            h.p.class("auth-fine").children("12 to 128 characters. Verify your address with a six-digit code before signing in."),
            submit("Create account")
          )
        case "Verify":
        case "ResetCode":
          return form(
            codeField(),
            step === "ResetCode" &&
              passwordField("new-password", "New password", model.newPassword, (password) => AuthPageMessage.UpdatedNewPassword({ password }), "new-password", NEW_PASSWORD_MIN),
            submit(step === "Verify" ? "Verify" : "Reset password")
          )
        case "ResetAddress":
          return form(emailField("email"), submit("Send reset code"))
        default:
          return form(
            emailField("username email"),
            passwordField("password", "Password", model.password, (password) => AuthPageMessage.UpdatedPassword({ password }), "current-password", PASSWORD_MIN),
            submit("Sign in")
          )
      }
    })()

    const delivery = AsyncResult.isSuccess(h.queries.delivery) ? h.queries.delivery.value.mail : "unknown"
    const sentTo = `Use the latest six-digit code for ${address} within 10 minutes.`
    const intro = (() => {
      switch (step) {
        case "SignUp":
          return "Create an account to start a journal on this phone."
        case "Verify":
          return model.info === "unverified" ? "This address still needs verification. Enter the code or request a new one." : sentTo
        case "ResetAddress":
          return "Enter your email for a six-digit code. Resetting signs you out on all devices. Offline devices lock when they next connect."
        case "ResetCode":
          return `If ${address} has an account, use the latest code within 10 minutes. Resetting ends all sessions.`
        default:
          return h.props.resume ? "Sign in with the same account to sync changes saved on this device."
            : model.launch === "installed" ? "Opened from the home screen. Sign in online, then check Offline access in Settings."
            : "Sign in to open your journal on this phone."
      }
    })()

    const title = step === "SignUp" ? "Create your account"
      : step === "Verify" ? delivery === "email" ? "Check your email" : "Verify your address"
      : step === "ResetAddress" ? "Reset your password"
      : step === "ResetCode" ? "Set a new password"
      : h.props.resume ? "Resume sync" : "Welcome to Somna"

    return h.div.class("page page-auth").children(
      h.div.class("auth-card").children(
        hero,
        h.div.class("auth-body").children(
          CleanupNotice(h, {}),
          // How access ended, in its own words: a sign-out still waiting on the server, one completed, a lock, an expiry.
          step === "SignIn" && SignOutNotice(h, {}),
          h.h1.class("auth-title").children(title),
          h.p.class("auth-sub").children(intro),
          step !== "SignIn" && delivery === "local" && h.p.class("auth-fine").children(
            "This preview keeps codes in a private local inbox. No email is sent. The server operator can retrieve your code with ",
            h.code.children("bun run mail"), "."),
          step !== "SignIn" && delivery === "unavailable" && Notice(h, { tone: "error", children: [
            "The server’s email delivery settings are incomplete. Codes are unavailable until the operator fixes them."
          ] }),
          model.info === "passwordReset" && Notice(h, { tone: "success", children: ["Password changed. Sign in with your new password."] }),
          model.error !== null && !(delivery === "unavailable" && model.error === "delivery") &&
            Notice(h, { tone: "error", alert: true, children: [describeError(model.error)] }),
          body,
          links.length > 0 && h.div.class("ac-links").children(links),
          h.div.class("auth-switch").children(
            step === "SignUp"
              ? [h.span.children("Already have an account?"), quiet("Sign in", AuthPageMessage.ClickedSignIn())]
              : step === "SignIn"
              ? [h.span.children("New to Somna?"), quiet("Create an account", AuthPageMessage.ClickedSignUp())]
              : [quiet("Back to sign in", AuthPageMessage.ClickedSignIn())]
          ),
          h.props.resume
            ? h.a.class("mn-btn mn-btn-ghost mn-btn-md").attr("href", AppRoute.Logbook.href()).children("Back to Logbook")
            : h.p.class("auth-fine").children(
                "Dreams and kept recordings sync across devices on this server. Use a sample account and fictional entries. ",
                h.a.attr("href", AppRoute.Help.href()).children("Privacy and install help")
              )
        )
      ),
      Sheet(h, {
        open: model.switching !== null,
        title: "Use a different account?",
        description: "This phone holds the journal of another account. Its entries and unsynced changes stay here, but won't sync until you sign back in to that account.",
        onRequestClose: () => AuthPageMessage.CancelledSwitch(),
        children: [
          h.div.class("composer-actions").children(
            Button(h, { variant: "tonal", class: "mn-wide", onPress: AuthPageMessage.CancelledSwitch() }).children("Keep the other account"),
            Button(h, { variant: "primary", class: "mn-wide", onPress: AuthPageMessage.ConfirmedSwitch() }).children("Switch to this account")
          )
        ]
      })
    )
  }
}).pipe(
  Component.provide(Layer.mergeAll(
    CodeDelivery.layer, SubmitAuth.layer, ResendCode.layer, EndSession.layer,
    ReadSignOut.layer, RetrySignOut.layer, DismissOutcome.layer
  ).pipe(Layer.provide(Auth.layer)))
)
