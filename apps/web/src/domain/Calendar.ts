const formatters = new Map<string, Intl.DateTimeFormat | null>()

/** Whether the browser knows a time zone by that name. */
export const zoneSupported = (zone: string): boolean => {
  if (zone === "" || formatters.get(zone) === null) return false
  if (!formatters.has(zone)) {
    try {
      formatters.set(zone, new Intl.DateTimeFormat("en-GB", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))
    } catch {
      formatters.set(zone, null)
    }
  }
  return formatters.get(zone) != null
}

interface Wall {
  readonly year: number
  readonly month: number
  /** The day of the month, 1 to 31. */
  readonly day: number
  readonly minutes: number
}

/** The wall clock in a zone: the calendar day and the minutes since midnight. */
export const wallOf = (zone: string, epoch: number): Wall => {
  if (!zoneSupported(zone)) throw new RangeError("Unknown time zone")
  const parts = formatters.get(zone)!.formatToParts(new Date(epoch))
  const read = (type: string): number => Number(parts.find((part) => part.type === type)?.value)
  return { year: read("year"), month: read("month"), day: read("day"), minutes: read("hour") * 60 + read("minute") }
}

/** The zone's offset from UTC in minutes at an instant, to the minute. */
export const offsetAt = (zone: string, epoch: number): number => {
  const wall = wallOf(zone, epoch)
  return Date.UTC(wall.year, wall.month - 1, wall.day, 0, wall.minutes) / 60_000 - Math.floor(epoch / 60_000)
}

/**
 * The instant a wall-clock time names in a zone. A time the clocks skipped
 * over is read on the earlier offset, which lands after the gap; a time the
 * clocks repeated takes its first occurrence. Either way every device gets
 * the same instant.
 */
export const instantAt = (zone: string, year: number, month: number, day: number, minutes: number): number => {
  const wall = Date.UTC(year, month - 1, day, 0, minutes)
  const dayMs = 86_400_000
  const earlyOffset = offsetAt(zone, wall - dayMs)
  const lateOffset = offsetAt(zone, wall + dayMs)
  const first = wall - earlyOffset * 60_000
  if (earlyOffset === lateOffset || offsetAt(zone, first) === earlyOffset) return first
  const second = wall - lateOffset * 60_000
  return offsetAt(zone, second) === lateOffset ? second : first
}
