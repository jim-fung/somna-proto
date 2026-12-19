/**
 * Storage failures as the page sees them. A code is the only detail that leaves
 * the worker: messages are fixed text and never include entry text, tags or SQL.
 */
export type JournalErrorCode =
  | "invalid"
  | "conflict"
  | "operation_mismatch"
  | "busy"
  | "unavailable"
  | "quota"
  | "key_missing"
  | "unresponsive"
  | "closed"
  | "cleanup_pending"
  | "storage"

const MESSAGES: Record<JournalErrorCode, string> = {
  invalid: "The entry could not be accepted.",
  conflict: "This entry changed since it was opened.",
  operation_mismatch: "This request was already used for a different save.",
  busy: "Storage is in use in another tab or window.",
  unavailable: "On-device storage is not available.",
  quota: "On-device storage is full.",
  key_missing: "The local journal key is unavailable.",
  unresponsive: "Storage did not answer in time.",
  closed: "Storage was closed before the entry was saved.",
  cleanup_pending: "The recording was removed but key deletion could not be verified.",
  storage: "On-device storage failed.",
}

export const isJournalErrorCode = (value: unknown): value is JournalErrorCode =>
  typeof value === "string" && Object.hasOwn(MESSAGES, value)

export class JournalError extends Error {
  readonly code: JournalErrorCode
  /** Opaque id of the save intent, when the failure belongs to one. */
  readonly operationId: string | undefined

  constructor(code: JournalErrorCode, operationId?: string) {
    super(MESSAGES[isJournalErrorCode(code) ? code : "storage"])
    this.name = "JournalError"
    this.code = isJournalErrorCode(code) ? code : "storage"
    this.operationId = operationId
  }
}
