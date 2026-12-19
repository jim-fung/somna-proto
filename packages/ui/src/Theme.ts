import { Schema } from "effect"

/**
 * The three Somna palettes. Midnight is the dim night surface used during
 * configured sleep hours; Daylight and Indigo follow the system appearance.
 */
export const Theme = Schema.Literals(["midnight", "daylight", "indigo"])
export type Theme = typeof Theme.Type

/** `auto` follows the clock and the system appearance; the others are manual overrides. */
export const ThemeOverride = Schema.Literals(["auto", "midnight", "daylight", "indigo"])
export type ThemeOverride = typeof ThemeOverride.Type

/** A local wall-clock time as `HH:MM`. */
export const ClockTime = Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/))
export type ClockTime = typeof ClockTime.Type

/**
 * The hours during which Somna opens dim and on Capture. An interval may
 * cross midnight; equal start and end give no sleep hours.
 */
export const SleepHours = Schema.Struct({
  start: ClockTime,
  end: ClockTime
})
export type SleepHours = typeof SleepHours.Type

export const defaultSleepHours: SleepHours = { start: "23:00", end: "07:00" }

export const defaultThemeOverride: ThemeOverride = "auto"

/** Minutes since local midnight. */
export const minutesOfDay = (time: ClockTime): number => {
  const [h, m] = time.split(":")
  return Number(h) * 60 + Number(m)
}

export const formatClockTime = (minutes: number): ClockTime => {
  const wrapped = ((minutes % 1440) + 1440) % 1440
  const h = Math.floor(wrapped / 60)
  const m = wrapped % 60
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}` as ClockTime
}

/** Half-open interval: with 23:00–07:00, 23:00 and 03:12 are inside, 22:59 and 07:00 are not. */
export const inSleepHours = (hours: SleepHours, minutes: number): boolean => {
  const start = minutesOfDay(hours.start)
  const end = minutesOfDay(hours.end)
  if (start === end) return false
  return start > end ? minutes >= start || minutes < end : minutes >= start && minutes < end
}

export const resolveTheme = (input: {
  readonly override: ThemeOverride
  readonly systemDark: boolean
  readonly minutesOfDay: number
  readonly sleep: SleepHours
}): Theme => {
  if (input.override !== "auto") return input.override
  if (inSleepHours(input.sleep, input.minutesOfDay)) return "midnight"
  return input.systemDark ? "indigo" : "daylight"
}
