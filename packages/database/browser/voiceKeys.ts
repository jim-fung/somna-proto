/**
 * Per-recording keys for the audio in the journal database.
 *
 * Each recording gets its own non-extractable AES-GCM key, kept in IndexedDB
 * inside the worker and named by owner and recording. The database holds only
 * ciphertext; removing the key makes a wiped recording unreadable for good,
 * which matters because Turso cannot erase deleted pages physically.
 */
import { JournalError } from "./errors.ts"

const DATABASE = "somna-voice-keys"
const STORE = "keys"
const IV_BYTES = 12

export interface VoiceKeys {
  readonly put: (name: string, key: CryptoKey) => Promise<void>
  readonly get: (name: string) => Promise<CryptoKey | null>
  readonly remove: (name: string) => Promise<void>
  readonly names: () => Promise<Array<string>>
}

/** A key's name is the owner and the recording it belongs to. */
export const voiceKeyName = (ownerId: string, id: string): string => JSON.stringify([ownerId, id])

const unavailable = () => new JournalError("unavailable")

export function openVoiceKeys(database = DATABASE): Promise<VoiceKeys> {
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB
  if (!factory) return Promise.reject(unavailable())
  return new Promise<VoiceKeys>((resolve, reject) => {
    const request = factory.open(database, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onerror = request.onblocked = () => reject(unavailable())
    request.onsuccess = () => {
      const db: IDBDatabase = request.result
      db.onversionchange = () => db.close()
      const run = (mode: IDBTransactionMode, name: string, op: (store: IDBObjectStore) => IDBRequest): Promise<unknown> =>
        new Promise((done, fail) => {
          const tx = db.transaction(STORE, mode)
          const result = op(tx.objectStore(STORE))
          tx.oncomplete = () => done(result.result)
          tx.onabort = tx.onerror = () => fail(unavailable())
        })
      resolve({
        put: async (name, key) => {
          await run("readwrite", name, (store) => store.put(key, name))
        },
        get: async (name) => {
          const value: unknown = await run("readonly", name, (store) => store.get(name))
          return value instanceof CryptoKey ? value : null
        },
        remove: async (name) => {
          await run("readwrite", name, (store) => store.delete(name))
        },
        names: async () => {
          const keys: unknown = await run("readonly", "", (store) => store.getAllKeys())
          return Array.isArray(keys) ? (keys.filter((key) => typeof key === "string") as string[]) : []
        },
      })
    }
  })
}

export const generateVoiceKey = (): Promise<CryptoKey> =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])

/** Ties every chunk to its recording, its owner and its position. */
const binding = (ownerId: string, id: string, sequence: number): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(`${voiceKeyName(ownerId, id)}:${sequence}`)

/** A chunk as stored: the fresh IV, then the ciphertext and its authentication tag. */
export async function sealChunk(
  key: CryptoKey,
  ownerId: string,
  id: string,
  sequence: number,
  plain: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: binding(ownerId, id, sequence), tagLength: 128 }, key, plain),
  )
  const out = new Uint8Array(IV_BYTES + sealed.length)
  out.set(iv, 0)
  out.set(sealed, IV_BYTES)
  return out
}

/** Reads a chunk back. Anything moved, reordered or recorded under another key fails here. */
export async function openChunk(
  key: CryptoKey,
  ownerId: string,
  id: string,
  sequence: number,
  sealed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  if (sealed.length < IV_BYTES + 16) throw new JournalError("storage")
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: sealed.subarray(0, IV_BYTES), additionalData: binding(ownerId, id, sequence), tagLength: 128 },
    key,
    sealed.subarray(IV_BYTES),
  ).catch(() => {
    throw new JournalError("storage")
  })
  return new Uint8Array(plain)
}

/** Bytes as the database returned them, as one exact copy WebCrypto accepts. */
export const toBytes = (value: unknown): Uint8Array<ArrayBuffer> => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value as Uint8Array)
  if (Array.isArray(value)) return Uint8Array.from(value as number[])
  throw new JournalError("storage")
}
