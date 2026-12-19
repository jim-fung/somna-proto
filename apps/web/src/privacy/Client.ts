import { replica } from "../../../../packages/database/browser/replica.ts"
import type { Policy, PolicyPreview, TrashAction } from "../../../../packages/domain/src/retention.ts"
import { changedLocally, retry } from "../sync/Runtime.ts"
import { transport } from "../sync/Transport.ts"

const wire = (ownerId: string) => transport(ownerId, new AbortController().signal)

// The worker retains the last policy committed with the device's sync cursor.
// Offline edits cannot quietly change server retention or backup consent.
export const settings = async (ownerId: string) => {
  if (navigator.onLine) {
    try { return await wire(ownerId).settings() } catch { /* Offline journal stays accessible. */ }
  }
  return replica.settings(ownerId)
}
export const preview = (ownerId: string, policy: Policy) => wire(ownerId).preview(policy)
export const configure = async (ownerId: string, proposal: PolicyPreview) => {
  const result = await wire(ownerId).configure(proposal)
  retry(ownerId)
  return result
}
export const backup = (ownerId: string, mode: "status" | "create" | "verify") => wire(ownerId).backup(mode)
export const trashList = replica.trashList
export const trash = async (ownerId: string, id: string, action: TrashAction) => {
  await replica.trash(ownerId, id, action)
  changedLocally(ownerId, id)
}
