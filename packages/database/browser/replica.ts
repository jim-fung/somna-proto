/**
 * The local half of synchronization, behind the same database worker as the
 * journal and the recordings. The page's coordinator reads what is pending,
 * sends it, and feeds back what the server answers. Nothing here uses the
 * network; a rejected promise means the call was not committed.
 */
import type { PolicyState, TrashAction, TrashItem } from "../../domain/src/retention.ts"
import type { ApprovalDecision, ChangePage, DownloadStep, MediaState, ReplicaState, SyncOperation, SyncRecord, SyncValue } from "../../domain/src/sync.ts"
import { AUDIO_TIMEOUT_MS, CALL_TIMEOUT_MS, request } from "./connection.ts"

export type { MediaState, ReplicaState, PolicyState, TrashAction, TrashItem }

/** A page of changes applies many rows in one commit. */
const RECEIVE_TIMEOUT_MS = 30_000

export const replica = Object.freeze({
  /** The cursor, every unsent intent with its current value, the kept audio and the open conflicts. */
  state: (ownerId: string): Promise<ReplicaState> => request({ type: "replica-state", ownerId }, RECEIVE_TIMEOUT_MS) as Promise<ReplicaState>,
  /** Applies a page of changes and the cursor that follows it together. Unsent local edits stay unsent. */
  receive: async (ownerId: string, page: ChangePage): Promise<void> => {
    await request({ type: "replica-receive", ownerId, page }, RECEIVE_TIMEOUT_MS)
  },
  /** The server's answer to one sent operation: its intent is consumed and the result applied. */
  ack: async (ownerId: string, operation: SyncOperation, record: SyncRecord): Promise<void> => {
    await request({ type: "replica-ack", ownerId, operation, record })
  },
  /** Seals audio fetched from the server into this phone's storage. Only a still kept recording takes it. */
  download: (ownerId: string, id: string, step: DownloadStep): Promise<number> =>
    request({ type: "replica-download", ownerId, recordingId: id, step }, AUDIO_TIMEOUT_MS) as Promise<number>,
  /** Drops this phone's cached copy of a recording made elsewhere and excludes it from automatic downloads. */
  evict: async (ownerId: string, id: string): Promise<void> => {
    await request({ type: "replica-evict", ownerId, recordingId: id }, CALL_TIMEOUT_MS)
  },
  /** Queues the person's choice among conflicting versions against the server's current version. */
  decideApproval: async (ownerId: string, shown: ApprovalDecision, useCurrent: boolean): Promise<void> => {
    await request({ type: "replica-approval", ownerId, shown, useCurrent })
  },
  resolve: async (ownerId: string, id: string, version: number, value: SyncValue): Promise<void> => {
    await request({ type: "replica-resolve", ownerId, recordingId: id, version, value })
  },
  /** Entries in Recently Deleted, newest first. Only the server determines automatic expiry. */
  trashList: (ownerId: string): Promise<ReadonlyArray<TrashItem>> =>
    request({ type: "replica-trash-list", ownerId }, RECEIVE_TIMEOUT_MS) as Promise<ReadonlyArray<TrashItem>>,
  /**
   * Moves an entry to Recently Deleted, brings it back, or deletes it for good.
   * A restore and a purge must cite the trash event that is current now.
   */
  trash: async (ownerId: string, id: string, action: TrashAction): Promise<void> => {
    await request({ type: "replica-trash", ownerId, recordingId: id, action })
  },
  /** The account's retention policy as last heard from the server. */
  settings: (ownerId: string): Promise<PolicyState> => request({ type: "replica-settings", ownerId }) as Promise<PolicyState>,
})
