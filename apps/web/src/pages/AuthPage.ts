import { Effect, Layer, Option, Redacted, Schema } from "effect"
import { Command, Component, Head, Router, UiSchema, Validation } from "effect/ui"
import { Html } from "effect/ui/html"
import { Button, Landscape, Notice, Reflection, TextField, Theme } from "../../../../packages/ui/src/index.ts"
import { Access, AccessMessage } from "../account/Access.ts"
import { Account, Auth, AuthReason, AuthUnreachable } from "../account/Auth.ts"
import { AppRoute } from "../routes.ts"

const Mode = Schema.Literals(["signIn", "signUp"])
export type Mode = typeof Mode.Type

const Secret = Schema.Redacted(Schema.String)

type FieldName = "email" | "password"

export const AuthValidation = Validation.make({
  email: { required: "Enter your email", rules: [Validation.Rule.email()] },
  password: {
    value: Secret,
    required: "Enter a password",
    rules: [[(password) => Redacted.value(password).length >= 8, "At least 8 characters"]]
  }
})

const empty = Redacted.make("")
const blank = (mode: Mode): AuthPageModel => ({
  mode,
  form: AuthValidation.init({ email: "", password: empty }),
  submitting: false,
  error: null
})

const describeError = (reason: AuthReason | "unreachable"): string => {
  switch (reason) {
    case "credentials":
      return "That email and password don't match."
    case "exists":
      return "An account with this email already exists. Sign in instead."
    case "invalid":
      return "Check the details and try again."
    case "unreachable":
      return "Couldn't reach the account service. Check your connection and try again."
    default:
      return "The account service couldn't complete that. Try again."
  }
}

export const AuthPageMessage = UiSchema.TaggedEnum({
  UpdatedEmail: { email: Schema.String },
  UpdatedPassword: { password: Secret },
  SubmittedAuthForm: {},
  SucceededSignIn: { account: Account },
  RejectedSignIn: { reason: AuthReason },
  UnreachableSignIn: {},
  ClickedSwitchMode: {}
})

class SubmitAuth extends Command.Service<SubmitAuth>()("somna/account/Submit", {
  args: { mode: Mode, email: Schema.String, password: Secret },
  success: AuthPageMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const auth = yield* Auth
    // Better Auth needs a display name. Somna only asks for email and password.
    return ({ mode, email, password }) =>
      (mode === "signUp" ? auth.signUp({ name: "Dreamer", email, password }) : auth.signIn({ email, password })).pipe(
        Effect.flatMap((expected) => auth.session.pipe(
          Effect.filterOrFail(
            (current): current is Account => current?.id === expected.id,
            () => new AuthUnreachable()
          )
        )),
        Effect.match({
          onSuccess: (account) => AuthPageMessage.SucceededSignIn({ account }),
          onFailure: (error) =>
            "reason" in error
              ? AuthPageMessage.RejectedSignIn({ reason: error.reason })
              : AuthPageMessage.UnreachableSignIn()
        })
      )
  }))
}

const AuthPageModel = Schema.Struct({
  mode: Mode,
  form: AuthValidation.State,
  submitting: Schema.Boolean,
  error: Schema.NullOr(Schema.Literals(["credentials", "exists", "invalid", "unknown", "unreachable"]))
})
type AuthPageModel = typeof AuthPageModel.Type

/**
 * Sign in or create an account. The password is `Redacted` throughout: it
 * reaches only the request body, and a refusal clears it before a retry.
 */
export const AuthPage = Html.component({
  name: "AuthPage",
  props: Schema.Struct({ theme: Theme, resume: Schema.Boolean, redirect: Schema.Boolean }),
  model: AuthPageModel,
  message: AuthPageMessage,
  restore: false
}).make({
  init: ($) => blank("signIn"),
  update: {
    UpdatedEmail: ($, { email }) => $.evolve({ form: AuthValidation.change($.model.form, "email", email), error: null }),
    UpdatedPassword: ($, { password }) =>
      $.evolve({ form: AuthValidation.change($.model.form, "password", password), error: null }),
    SubmittedAuthForm: ($) => {
      if ($.model.submitting) return $.model
      const form = AuthValidation.submit($.model.form)
      return Option.match(AuthValidation.validate(form).value, {
        onNone: () => $.evolve({ form, error: null }),
        onSome: ({ email, password }) =>
          $.evolve({ form, submitting: true, error: null }).run(
            SubmitAuth.make({ mode: $.model.mode, email: email.trim(), password })
          )
      })
    },
    // Only a verified sign-in opens a journal: the access provider binds and scopes it.
    SucceededSignIn: ($, { account }) => {
      const signedIn = $.set(blank($.model.mode)).send(Access, AccessMessage.SignedIn({ account }))
      return $.props.redirect
        ? signedIn.run(Router.navigable(AppRoute).Logbook.replace().pipe(Command.asNoop))
        : signedIn
    },
    // The address stays; a refused password is cleared before the next try.
    RejectedSignIn: ($, { reason }) =>
      $.evolve({
        form: reason === "credentials" ? AuthValidation.change($.model.form, "password", empty) : $.model.form,
        submitting: false,
        error: reason
      }),
    UnreachableSignIn: ($) => $.evolve({ submitting: false, error: "unreachable" }),
    ClickedSwitchMode: ($) => $.model.submitting ? $.model : blank($.model.mode === "signIn" ? "signUp" : "signIn")
  },
  head: ({ props }) => [Head.title(props.theme === "midnight" ? "Somna" : "Sign in")],
  view: (h, model) => {
    const { fields } = AuthValidation.validate(model.form)
    const signingIn = model.mode === "signIn"
    // While a form-level refusal shows, it is the one message about the password.
    const invalid = (name: FieldName): string | null =>
      model.error === null && fields[name]._tag === "Invalid" ? (fields[name].errors[0] ?? null) : null
    return h.div.class("page page-auth").children(
      h.div.class("auth-card").children(
        !h.props.resume && h.div.class("auth-hero").children(
          Landscape(h, h.props.theme),
          Reflection(h, { class: "auth-mark" }),
          h.span.class("wordmark").children("Somna")
        ),
        h.div.class("auth-body").children(
          h.h1.class("auth-title").children(h.props.resume ? "Resume sync" : signingIn ? "Welcome to Somna" : "Create your account"),
          h.p.class("auth-sub").children(
            h.props.resume ? "Sign in with the same account to sync changes saved on this device." : signingIn
              ? "Sign in to open your journal on this phone."
              : "Create an account to start a journal on this phone."
          ),
          model.error !== null && Notice(h, { tone: "error", alert: true, children: [describeError(model.error)] }),
          h.form
            .attr("novalidate", "")
            .on("submit", AuthPageMessage.SubmittedAuthForm())
            .class("auth-form")
            .children(
              TextField(h, {
                key: "email",
                label: "Email",
                value: fields.email.value,
                error: invalid("email"),
                onUpdate: (email) => AuthPageMessage.UpdatedEmail({ email }),
                type: "email",
                name: "email",
                autocomplete: "email",
                inputmode: "email",
                autocapitalize: "none",
                spellcheck: false,
                disabled: model.submitting
              }),
              // No `name`: the form never reports what was typed here.
              TextField(h, {
                key: "password",
                label: signingIn ? "Password" : "Choose a password",
                value: Redacted.value(fields.password.value),
                error: invalid("password"),
                onUpdate: (password) => AuthPageMessage.UpdatedPassword({ password: Redacted.make(password) }),
                type: "password",
                autocomplete: signingIn ? "current-password" : "new-password",
                disabled: model.submitting
              }),
              !signingIn && h.p.class("auth-fine").children("Choose a unique passphrase of 12 or more characters."),
              Button(h, {
                type: "submit",
                variant: "primary",
                size: "lg",
                class: "mn-wide",
                disabled: model.submitting,
                focusableWhenDisabled: true
              }).children(model.submitting ? "One moment…" : signingIn ? "Sign in" : "Create account")
            ),
          h.props.resume ? h.a.class("mn-btn mn-btn-ghost mn-btn-md").attr("href", AppRoute.Logbook.href()).children("Back to Logbook") : h.p.class("auth-switch").children(
            signingIn ? "New to Somna?" : "Already have an account?",
            Button(h, { variant: "quiet", size: "sm", disabled: model.submitting, onPress: AuthPageMessage.ClickedSwitchMode() }).children(
              signingIn ? "Create an account" : "Sign in"
            )
          ),
          h.p.class("auth-fine").children(
            "Dreams and kept recordings sync across devices on this server. Use a sample account and fictional entries. ",
            h.a.attr("href", AppRoute.Help.href()).children("Privacy and install help")
          )
        )
      )
    )
  }
}).pipe(Component.provide(SubmitAuth.layer.pipe(Layer.provide(Auth.layer))))
