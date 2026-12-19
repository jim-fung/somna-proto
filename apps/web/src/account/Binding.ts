import { Context, Layer, Schema } from "effect"
import { forgetReminders } from "../install/daytime-client.ts"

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
  const prior = read()
  if (prior && prior !== accountId) forgetReminders(prior)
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
  const owner = read()
  if (owner) forgetReminders(owner)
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
 * Tells this window that it is locked. The other tabs hear it as a storage
 * event; the window that wrote the lock has to be told separately. If that
 * cannot be done, the page starts over on the locked surface rather than
 * leave a private view on screen.
 */
const announceLock = (): void => {
  try {
    window.dispatchEvent(new StorageEvent("storage", { key: LOCK_KEY, newValue: "1" }))
  } catch {
    window.location.reload()
  }
}
export { announceLock }

/**
 * Binds the account again after the server definitively refused a deletion:
 * the lock goes and the eligible journal reopens, here and in every tab, once
 * the session is checked again.
 */
const reopenBound = (accountId: string): void => {
  set(accountId)
  try {
    window.dispatchEvent(new StorageEvent("storage", { key: KEY, newValue: JSON.stringify({ id: accountId }) }))
  } catch {
    window.location.reload()
  }
}
export { reopenBound }

/** Locks for the account bound right now. The lock and the cleared binding reach every tab at once. */
export const lockBound = (): void => {
  lock()
  clear()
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
  /** Locks and clears the binding now, in every tab. Nothing is erased. */
  readonly lockBound: () => void
  /** Tells this window about a lock it wrote itself. Call it once the local state is in place. */
  readonly announceLock: () => void
}>()("somna/account/Binding") {
  static readonly layer = Layer.sync(Binding, () => Binding.of({ read, set, clear, locked, lock, unlock, lockBound, announceLock }))
}

export const bindingKey = KEY
export const lockKey = LOCK_KEY
