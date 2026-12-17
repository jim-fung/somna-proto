import { Context, Layer, Schema } from "effect"

const KEY = "somna.binding.v1"
/** Written by an explicit sign-out. While it exists, a session the server may still hold cannot reopen the journal. */
const LOCK_KEY = "somna.lock.v1"

const BindingRecord = Schema.Struct({ id: Schema.String })

/** The account id in a stored binding, or null when there is none or it can't be read. */
export const parseBinding = (raw: string | null): string | null => {
  try {
    return raw === null ? null : Schema.decodeUnknownSync(BindingRecord)(JSON.parse(raw)).id
  } catch {
    return null
  }
}

/** Whether a stored sign-out lock is present. */
export const parseLock = (raw: string | null): boolean => raw !== null

const read = (): string | null => {
  try {
    return parseBinding(localStorage.getItem(KEY))
  } catch {
    return null
  }
}

const set = (accountId: string): void => {
  try {
    // A binding is written only by a fresh explicit login, which lifts a sign-out lock first.
    localStorage.removeItem(LOCK_KEY)
    localStorage.setItem(KEY, JSON.stringify({ id: accountId }))
  } catch {
    // Storage refused: the account stays usable for this page only.
  }
}

const clear = (): void => {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing to remove.
  }
}

const locked = (): boolean => {
  try {
    return parseLock(localStorage.getItem(LOCK_KEY))
  } catch {
    return false
  }
}

const lock = (): void => {
  try {
    localStorage.setItem(LOCK_KEY, "1")
  } catch {
    // Storage refused: the lock holds for this page only.
  }
}

const unlock = (): void => {
  try {
    localStorage.removeItem(LOCK_KEY)
  } catch {
    // Nothing to remove.
  }
}

/**
 * Which account this installation is bound to: an opaque id, written once a
 * session has been verified and removed on sign-out. An ordinary expired
 * session leaves it in place, so the eligible local journal stays open.
 *
 * An explicit sign-out also sets a lock. It survives a reload and is lifted
 * only by a fresh explicit login, so a stale cookie or a returning network
 * cannot reopen the journal.
 */
export class Binding extends Context.Service<Binding, {
  readonly read: () => string | null
  readonly set: (accountId: string) => void
  readonly clear: () => void
  readonly locked: () => boolean
  readonly lock: () => void
  readonly unlock: () => void
}>()("somna/account/Binding") {
  static readonly layer = Layer.sync(Binding, () => Binding.of({ read, set, clear, locked, lock, unlock }))
}

export const bindingKey = KEY
export const lockKey = LOCK_KEY
