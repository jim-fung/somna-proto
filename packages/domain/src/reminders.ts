/** How far ahead private Web Push is booked. */
export const SCHEDULE_HORIZON_MS = 8 * 86_400_000

/** The most times one installation may have booked; above this the caller must show an error. */
export const SCHEDULE_LIMIT = 512
