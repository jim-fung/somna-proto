import { DUE_WINDOW_MS, type ReminderWindow } from "../../../../packages/domain/src/reminders.ts"

// Shared by the page and its worker. No journal keys, account identifiers,
// push credentials or technique labels are accessible through this store.
export type LocalWindow = ReminderWindow & { readonly until: number, readonly fingerprint: string, readonly renewAfter: number }
type Ledger = LocalWindow & { claimed: number[], shown: number[], displayFailed?: boolean }

const open = () => new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open("somna-daytime", 1)
  request.onupgradeneeded = () => request.result.createObjectStore("delivery")
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

/** Check and reserve the occurrence in one read/write transaction, even if
 * the foreground wakes at exactly the instant a push is delivered. */
async function change<T>(update: (row: Ledger | undefined) => [Ledger | undefined, T]): Promise<T> {
  const db = await open()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("delivery", "readwrite")
      const store = tx.objectStore("delivery")
      const read = store.get("current")
      let result: T
      read.onsuccess = () => {
        const [next, value] = update(read.result)
        result = value
        if (next === read.result) return
        if (next) store.put(next, "current")
        else store.delete("current")
      }
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error ?? new Error("Cannot update notification status"))
    })
  } finally { db.close() }
}

export const reminderWindow = () => change<Ledger | undefined>(row => [row, row])
export const invalidateReminder = () => change<void>(() => [undefined, undefined])

export const activateReminder = (window: LocalWindow) => change<void>(row => {
  const prior = row?.channel === window.channel ? row : undefined
  return [{ ...window, claimed: prior?.claimed ?? [], shown: prior?.shown ?? [], displayFailed: prior?.displayFailed ?? false }, undefined]
})

export const claimReminder = (channel: string, at: number, now: number) => change<boolean>(row => {
  if (!row || row.channel !== channel || !row.times.includes(at) || row.until <= now ||
      at > now || now - at >= DUE_WINDOW_MS || row.claimed.includes(at) || row.shown.includes(at)) return [row, false]
  return [{ ...row, claimed: [...row.claimed, at] }, true]
})

export const releaseReminder = (channel: string, at: number, failed = false) => change<void>(row => {
  if (!row || row.channel !== channel || !row.claimed.includes(at)) return [row, undefined]
  return [{ ...row, claimed: row.claimed.filter(t => t !== at), displayFailed: failed || !!row.displayFailed }, undefined]
})

export const finishReminder = (channel: string, at: number, background = false) => change<boolean>(row => {
  if (row?.channel !== channel || !row.times.includes(at) || !row.claimed.includes(at)) return [row, false]
  return [{ ...row, claimed: row.claimed.filter(t => t !== at), shown: [...row.shown, at],
    displayFailed: !background && !!row.displayFailed }, true]
})
