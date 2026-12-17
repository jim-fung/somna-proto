import { Context, Effect, Layer, Schema, Stream } from "effect"
import { Command, Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import {
  defaultSleepHours,
  defaultThemeOverride,
  SleepHours,
  ThemeOverride
} from "../../../../packages/ui/src/Theme.ts"
import { MAX_PINS, normalizeTags } from "../domain/Dream.ts"
import { defaultPins } from "../domain/Tags.ts"

export { SleepHours, ThemeOverride }

/** Appearance and the hours this phone keeps, as the person set them. Nothing private. */
export const Preferences = Schema.Struct({
  theme: ThemeOverride,
  sleep: SleepHours,
  pins: Schema.Array(Schema.String),
  holdToRecord: Schema.optionalKey(Schema.Boolean)
})
export type Preferences = typeof Preferences.Type

export const defaultPreferences: Preferences = {
  theme: defaultThemeOverride,
  sleep: defaultSleepHours,
  pins: [...defaultPins]
}

const preferencesKey = "somna.prefs.v1"

export class PreferencesStore extends Context.Service<PreferencesStore, {
  readonly read: () => Preferences
  readonly write: (prefs: Preferences) => void
}>()("somna/settings/Store") {
  static readonly layer = Layer.sync(PreferencesStore, () =>
    PreferencesStore.of({
      read: () => {
        try {
          const raw = localStorage.getItem(preferencesKey)
          return raw === null ? defaultPreferences : Schema.decodeUnknownSync(Preferences)(JSON.parse(raw))
        } catch {
          return defaultPreferences
        }
      },
      write: (prefs) => {
        try {
          localStorage.setItem(preferencesKey, JSON.stringify(prefs))
        } catch {
          // Storage refused: the choice holds for this page only.
        }
      }
    })
  )
}

export const PreferencesMessage = UiSchema.TaggedEnum({
  RequestedLoad: {},
  LoadedPreferences: { prefs: Preferences },
  ChangedTheme: { override: ThemeOverride },
  ChangedSleep: { sleep: SleepHours },
  ChangedGesture: { hold: Schema.Boolean },
  ChangedPins: { pins: Schema.Array(Schema.String) }
})

class LoadPreferences extends Command.Service<LoadPreferences>()("somna/settings/Load", {
  success: PreferencesMessage
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const store = yield* PreferencesStore
    return () => Effect.sync(() => PreferencesMessage.LoadedPreferences({ prefs: store.read() }))
  }))
}

class SavePreferences extends Command.Service<SavePreferences>()("somna/settings/Save", {
  args: { prefs: Preferences }
}) {
  static readonly layer = this.toLayer(Effect.gen(function*() {
    const store = yield* PreferencesStore
    return ({ prefs }) => Effect.sync(() => store.write(prefs))
  }))
}

/**
 * Appearance and sleep hours, hosted on the root so the theme, the home
 * screen and Capture's pins all read one value.
 */
export const PreferencesProvider = Html.component({
  name: "Preferences",
  model: Schema.Struct({ prefs: Preferences, loaded: Schema.Boolean }),
  message: PreferencesMessage,
  shares: {
    value: ({ model }) => ({ prefs: model.prefs, loaded: model.loaded }),
    receives: ["ChangedTheme", "ChangedSleep", "ChangedPins", "ChangedGesture"]
  },
  restore: false
}).make({
  init: () => ({ prefs: defaultPreferences, loaded: false }),
  update: {
    RequestedLoad: ($) => $.run(LoadPreferences.make()),
    LoadedPreferences: ($, { prefs }) => $.set({ prefs, loaded: true }),
    ChangedTheme: ($, { override }) => {
      const prefs = { ...$.model.prefs, theme: override }
      return $.evolve({ prefs }).run(SavePreferences.make({ prefs }))
    },
    ChangedSleep: ($, { sleep }) => {
      const prefs = { ...$.model.prefs, sleep: { start: sleep.start, end: sleep.end } }
      return $.evolve({ prefs }).run(SavePreferences.make({ prefs }))
    },
    ChangedGesture: ($, { hold }) => {
      const prefs = { ...$.model.prefs, holdToRecord: hold }
      return $.evolve({ prefs }).run(SavePreferences.make({ prefs }))
    },
    ChangedPins: ($, { pins }) => {
      const next = normalizeTags(pins)
      if (next.length > MAX_PINS) return $.model
      const prefs = { ...$.model.prefs, pins: next }
      return $.evolve({ prefs }).run(SavePreferences.make({ prefs }))
    }
  },
  subscriptions: () => [Subscription.make("load", Stream.make(PreferencesMessage.RequestedLoad()))]
})

// A hosted provider carries no Layers of its own: the root lists this Layer
// beside `PreferencesProvider`, so its Commands resolve where it is hosted.
export const preferencesLayers = Layer.mergeAll(LoadPreferences.layer, SavePreferences.layer).pipe(
  Layer.provide(PreferencesStore.layer)
)
