/**
 * Voice recordings on this phone, behind the same database worker as the
 * journal. Audio is encrypted per recording before it is stored; the worker
 * holds the keys and returns plain audio only to the account that owns it.
 */
import type { Dream } from "../../domain/src/dream.ts"
import type { VoiceApproval, VoiceItem, VoicePatch, VoiceService, VoiceStart } from "../../domain/src/voice.ts"
import { AUDIO_TIMEOUT_MS, request } from "./connection.ts"
import { JournalError } from "./errors.ts"

/** Share the database clock with an editor without moving any journal fields. */
export const reviewClock = async (ownerId: string) =>
  (await request({ type: "voice-clock", ownerId })) as { now: number; uncertain: boolean }

/** A serialized read of one receipt, also finishing any outstanding key
 * removal for this recording. It cannot issue another journal decision. */
export const reviewReceipt = async (ownerId: string, recordingId: string) =>
  (await request({ type: "voice-removal", ownerId, recordingId })) as {
    removed: boolean; operationId: string | null; cleanup: boolean
  }

interface AudioReply {
  readonly mime: string
  readonly data: Uint8Array<ArrayBuffer>
}

async function confirm(
  ownerId: string,
  id: string,
  expectedRevision: number,
  operationId: string,
  text: string,
  tags: ReadonlyArray<string>,
  approval: VoiceApproval | undefined,
  moveToTrash = false,
): Promise<Dream> {
  const command = approval === undefined
    ? { type: "voice-confirm" as const, ownerId, recordingId: id, expectedRevision, operationId, text, tags: [...tags] }
    : { type: "voice-confirm" as const, ownerId, recordingId: id, expectedRevision, operationId, text, tags: [...tags], approval }
  try {
    return (await request({ ...command, moveToTrash })) as Dream
  } catch (error) {
    // The operation id lets the page ask the journal whether this confirmation committed.
    if (error instanceof JournalError) throw new JournalError(error.code, operationId)
    throw error
  }
}

/** Recordings of the signed-in account. Nothing here reaches a server. */
export const voice: VoiceService = Object.freeze({
  begin: async (ownerId: string, start: VoiceStart): Promise<VoiceItem> =>
    (await request({ type: "voice-begin", ownerId, start: { ...start, tags: [...start.tags] } })) as VoiceItem,
  append: async (ownerId: string, id: string, sequence: number, data: Uint8Array, durationMs: number): Promise<VoiceItem> =>
    (await request({ type: "voice-append", ownerId, recordingId: id, sequence, data: new Uint8Array(data), durationMs })) as VoiceItem,
  update: async (ownerId: string, id: string, patch: VoicePatch, expectedRevision: number): Promise<VoiceItem> =>
    (await request({ type: "voice-update", ownerId, recordingId: id, patch: { ...patch }, expectedRevision })) as VoiceItem,
  keep: async (ownerId: string, id: string, expectedRevision: number, playableMs?: number): Promise<VoiceItem> =>
    (await request({ type: "voice-keep", ownerId, recordingId: id, expectedRevision,
      ...(playableMs === undefined ? {} : { playableMs }) })) as VoiceItem,
  list: async (ownerId: string): Promise<ReadonlyArray<VoiceItem>> =>
    (await request({ type: "voice-list", ownerId })) as VoiceItem[],
  get: async (ownerId: string, id: string): Promise<VoiceItem | null> =>
    (await request({ type: "voice-get", ownerId, recordingId: id })) as VoiceItem | null,
  audio: async (ownerId: string, id: string): Promise<Blob> => {
    const reply = (await request({ type: "voice-audio", ownerId, recordingId: id }, AUDIO_TIMEOUT_MS)) as AudioReply
    return new Blob([reply.data], { type: reply.mime })
  },
  confirm,
  discard: async (ownerId: string, id: string, expectedRevision: number): Promise<void> => {
    await request({ type: "voice-discard", ownerId, recordingId: id, expectedRevision })
  },
})
