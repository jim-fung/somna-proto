import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Dream, DreamSchema, SaveInputSchema } from "../domain/Dream.ts"
import { describeCode, type JournalCode } from "./Journal.ts"

export { Dream, DreamSchema, SaveInputSchema }
export { describeCode }
export { DreamNotFound, GetDream, ListDreams, ProbeJournal, journalLayers } from "./Queries.ts"

const sessionText = {
  Verified: "Signed in · entries are kept on this device",
  Ended: "Session ended · entries stay on this device",
  Unreachable: "Offline · entries stay on this device"
} as const

export type SessionKind = keyof typeof sessionText

/** One honest line about where things stand. Never a sync claim. */
export const localStatus = (
  session: SessionKind,
  probe: AsyncResult.AsyncResult<boolean, unknown>
): { readonly text: string; readonly offline: boolean } => {
  const offline = session !== "Verified"
  if (AsyncResult.isInitial(probe)) return { text: "Checking this phone…", offline }
  if (AsyncResult.isFailure(probe)) return { text: "On-device storage isn't answering", offline: true }
  return { text: sessionText[session], offline }
}

/** Why a read failed, in words that carry no entry text. */
export const failureText = (failure: AsyncResult.Failure<unknown, unknown>, fallback: string): string => {
  const error = AsyncResult.error(failure)
  if (Option.isNone(error)) return fallback
  const cause = error.value
  return typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? describeCode(cause.code as JournalCode)
    : fallback
}
