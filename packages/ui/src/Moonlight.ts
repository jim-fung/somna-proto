/**
 * Moonlight: Somna's thin, styled wrappers over the Effect UI kit.
 *
 * Each wrapper keeps the kit's behaviour and accessibility and only adds the
 * `mn-*` class contract that `styles.css` styles. Colours come from the
 * palette's CSS variables, so the same markup serves Midnight, Daylight and
 * Indigo.
 */
import type { Renderer, View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { X } from "lucide"
import { Button as KitButton, Dialog, Field, Input, RadioGroup, ToggleGroup } from "effect/ui/kit"
import { Icon } from "./Icon.ts"

export type ButtonVariant = "primary" | "tonal" | "ghost" | "quiet" | "danger"
export type ButtonSize = "md" | "lg" | "sm"

export interface ButtonOptions<M> {
  /** Left out on a submit button: the form's own submission is the press. */
  readonly onPress?: M | undefined
  readonly disabled?: boolean | undefined
  readonly focusableWhenDisabled?: boolean | undefined
  readonly variant?: ButtonVariant | undefined
  readonly size?: ButtonSize | undefined
  readonly type?: "button" | "submit" | "reset" | undefined
  readonly class?: string | undefined
}

/** A button. The caller chains its label with `.children(...)`. */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions<M>) =>
  KitButton(h, {
    props: {
      disabled: options.disabled,
      focusableWhenDisabled: options.focusableWhenDisabled,
      type: options.type
    },
    onPress: options.onPress
  }).class(
    "mn-btn",
    `mn-btn-${options.variant ?? "tonal"}`,
    `mn-btn-${options.size ?? "md"}`,
    options.class
  )

/** A 44px square button that holds one icon and is named by `label`. */
export const IconButton = <M>(
  h: Html.H<M>,
  options: {
    readonly onPress: M
    readonly label: string
    readonly disabled?: boolean | undefined
    readonly class?: string | undefined
  },
  icon: Parameters<typeof Icon<M>>[1]
) =>
  Button(h, { onPress: options.onPress, disabled: options.disabled, variant: "quiet", class: options.class })
    .class("mn-iconbtn")
    .attr("aria-label", options.label)
    .children(Icon(h, icon))

export interface TextFieldOptions<M> {
  readonly key: string
  readonly label: string
  readonly value: string
  readonly error: string | null
  readonly onUpdate: (value: string) => M
  readonly type?: "text" | "email" | "password" | "search" | "time" | undefined
  readonly name?: string | undefined
  readonly autocomplete?: string | undefined
  readonly placeholder?: string | undefined
  readonly inputmode?: "text" | "email" | "search" | "numeric" | undefined
  readonly autocapitalize?: "none" | "sentences" | "off" | undefined
  readonly spellcheck?: boolean | undefined
  readonly maxlength?: number | undefined
  readonly disabled?: boolean | undefined
}

/** A labelled text field: kit `Field` around kit `Input`. */
export const TextField = <M>(h: Html.H<M>, options: TextFieldOptions<M>) =>
  Field(h, {
    key: options.key,
    props: {
      invalid: options.error !== null,
      filled: options.value !== "",
      disabled: options.disabled
    },
    view: (field) =>
      field.root(h.div.class("mn-field")).children(
        field.label(h.label.class("mn-label")).children(options.label),
        Input(h, {
          element: field.control(h.input.class("mn-input")).attrs({
            type: options.type ?? "text",
            name: options.name,
            autocomplete: options.autocomplete,
            placeholder: options.placeholder,
            inputmode: options.inputmode,
            autocapitalize: options.autocapitalize,
            spellcheck: options.spellcheck === undefined ? undefined : `${options.spellcheck}`,
            maxlength: options.maxlength === undefined ? undefined : String(options.maxlength)
          }),
          props: { value: options.value, disabled: options.disabled },
          onUpdate: ({ value }) => options.onUpdate(value)
        }),
        field.error(h.p.class("mn-error"))?.children(options.error ?? "")
      )
  })

export interface TextAreaOptions<M> {
  readonly description?: string
  readonly key: string
  readonly label: string
  readonly value: string
  readonly error: string | null
  readonly onUpdate: (value: string) => M
  readonly rows?: number | undefined
  readonly placeholder?: string | undefined
  readonly name?: string | undefined
  readonly maxlength?: number | undefined
  readonly disabled?: boolean | undefined
  /** Names the `<textarea>` so a Command can focus it once drawn. */
  readonly textareaRef?: Renderer.Ref<HTMLTextAreaElement> | undefined
}

/** A labelled multi-line field whose value lives in the caller's Model. */
export const TextArea = <M>(h: Html.H<M>, options: TextAreaOptions<M>) =>
  Field(h, {
    key: options.key,
    props: {
      invalid: options.error !== null,
      filled: options.value !== "",
      described: options.description !== undefined,
      disabled: options.disabled
    },
    view: (field) =>
      field.root(h.div.class("mn-field", "mn-field-area")).children(
        field.label(h.label.class("mn-label")).children(options.label),
        field.control((options.textareaRef === undefined ? h.textarea : h.textarea.ref(options.textareaRef)).class("mn-input", "mn-textarea"))
          .attrs({
            rows: options.rows === undefined ? undefined : String(options.rows),
            placeholder: options.placeholder,
            name: options.name,
            maxlength: options.maxlength === undefined ? undefined : String(options.maxlength)
          })
          .value(options.value)
          .on("input", ({ value }) => options.onUpdate(value)),
        options.description !== undefined && field.description(h.small).children(options.description),
        field.error(h.p.class("mn-error"))?.children(options.error ?? "")
      )
  })

/** Several tags can be pressed at once: kit `ToggleGroup` in multiple mode. */
export const TagGroup = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly value: ReadonlyArray<string>
    readonly items: ReadonlyArray<string>
    readonly label: string
    readonly disabled?: boolean | undefined
    readonly onToggle: (value: ReadonlyArray<string>) => M
  }
) =>
  ToggleGroup(h, {
    key: options.key,
    props: {
      value: options.value,
      items: options.items.map((value) => ({ value })),
      multiple: true,
      disabled: options.disabled
    },
    onEmit: ({ value }) => options.onToggle(value),
    view: (group) =>
      group.root(h.div.class("mn-tags").attr("aria-label", options.label)).children(
        options.items.map((value) => group.item({ element: h.button.class("mn-chip"), value }).children(value))
      )
  })

/** One of several choices: kit `RadioGroup`. */
export const ChoiceGroup = <M>(
  h: Html.H<M>,
  options: {
    readonly key?: string | undefined
    readonly value: string
    readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>
    readonly label: string
    readonly onPicked: (value: string) => M
  }
) =>
  RadioGroup(h, {
    key: options.key,
    props: { value: options.value, items: options.items },
    onEmit: { Picked: ({ value }) => options.onPicked(value) },
    view: (group) =>
      group.root(h.div.class("mn-choice").attr("aria-label", options.label)).children(
        options.items.map((item) =>
          h.label.class("mn-choice-item").children(
            group.radio({ element: h.button.class("mn-choice-radio"), value: item.value }).children(
              group.indicator({ element: h.span.class("mn-choice-dot"), value: item.value })
            ),
            h.span.class("mn-choice-label").children(item.label)
          )
        )
      )
  })

/**
 * A bottom sheet on a phone and a centred dialog on a wider screen: kit
 * `Dialog`. The consumer owns `open`; every dismissal asks `onRequestClose`.
 */
export const Sheet = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly open: boolean
    readonly title: string
    readonly description?: string | undefined
    readonly onRequestClose: () => M
    readonly children: C
  }
) =>
  Dialog(h, {
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => options.onRequestClose(),
      Settled: () => undefined
    },
    view: (dialog) =>
      h.div.class("mn-sheet-root").children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class("mn-backdrop")),
          dialog.viewport(h.div.class("mn-viewport")).children(
            dialog.popup(h.div.class("mn-sheet")).children(
              dialog.title(h.h2.class("mn-sheet-title")).children(options.title),
              options.description === undefined
                ? null
                : dialog.description(h.p.class("mn-sheet-desc")).children(options.description),
              dialog.close(h.button.class("mn-sheet-close")).children(Icon(h, X, { label: "Close" })),
              h.div.class("mn-sheet-body").children(options.children)
            )
          )
        )
      )
  })

/** A quiet inline notice. `tone` picks the colour; `alert` makes it assertive. */
export const Notice = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly tone: "info" | "error" | "success" | "offline"
    readonly alert?: boolean | undefined
    readonly children: C
  }
) =>
  h.div
    .class("mn-notice", `mn-notice-${options.tone}`)
    .attr("role", options.alert === true ? "alert" : "status")
    .children(options.children)

/** An indeterminate progress indicator, decorative. */
export const Spinner = <M>(h: Html.H<M>) => h.span.class("mn-spinner").attr("aria-hidden", "true")
