import type { VoiceItem, VoicePatch, VoiceStart } from "../../domain/src/voice.ts"

/** Why a capture could not start, or went on no further. None of these carries audio. */
export type CaptureFailure =
  | "denied"
  | "unavailable"
  | "unsupported"
  | "cancelled"
  | "busy"
  | "storage"
  | "failed"

/** Why a capture ended before its Stop finished on its own terms. */
export type Interruption =
  | "hidden"
  | "track-lost"
  | "limit"
  | "left"
  | "unmounted"
  | "recorder-error"
  | "storage"

/** What a stopped capture left on this device. */
export interface DraftSummary {
  readonly id: string
  readonly mime: string
  readonly durationMs: number
  /** Chunks the recorder produced. */
  readonly chunks: number
  readonly bytes: number
  /** True unless a deliberate Stop finalized every chunk. */
  readonly interrupted: boolean
  readonly revision: number
  /** Every chunk was written and the draft was marked finished. */
  readonly complete: boolean
}

export type CaptureEvent =
  | {
      readonly _tag: "Checkpointed"
      readonly sequence: number
      readonly durationMs: number
      readonly confirmedChunks: number
      readonly failedChunks: number
      readonly bytes: number
      readonly revision: number
    }
  | { readonly _tag: "Interrupted"; readonly reason: Interruption; readonly draft: DraftSummary }
  | { readonly _tag: "Failed"; readonly reason: CaptureFailure }

/** The part of the device's voice service a capture writes through. */
export interface VoiceWriter {
  audio(ownerId: string, id: string): Promise<Blob>
  begin(ownerId: string, start: VoiceStart): Promise<VoiceItem>
  append(ownerId: string, id: string, sequence: number, data: Uint8Array, durationMs: number): Promise<VoiceItem>
  update(ownerId: string, id: string, patch: VoicePatch, expectedRevision: number): Promise<VoiceItem>
  discard(ownerId: string, id: string, expectedRevision: number): Promise<void>
}

export class CaptureError extends Error {
  readonly reason: CaptureFailure
  constructor(reason: CaptureFailure) {
    super(reason)
    this.name = "CaptureError"
    this.reason = reason
  }
}

/** One checkpoint of audio, about a second. */
export const CHECKPOINT_MS = 1000
/** The longest capture, matching what analysis accepts. */
export const MAX_DURATION_MS = 10 * 60 * 1000
/** How long a Stop waits for a recorder that never reports that it stopped. */
const STOP_GRACE_MS = 3000

/** Decode the bytes the journal can actually read. Metadata and timer
 * values alone cannot prove that a clip plays. Never open an audio output. */
export async function playableDuration(blob: Blob): Promise<number> {
  if (!blob.size || typeof OfflineAudioContext === "undefined") return 0
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const decode = async () => {
      const context = new OfflineAudioContext(1, 1, 8000)
      const audio = await context.decodeAudioData(await blob.arrayBuffer())
      return Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration * 1000) : 0
    }
    return await Promise.race([
      decode(),
      new Promise<number>(resolve => { timer = setTimeout(() => resolve(0), 8000) })
    ])
  } catch {
    return 0
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const candidates: ReadonlyArray<string> = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus"
]

/** The first recorder format this browser names, or null to let it choose. */
export const pickMimeType = (): string | null => {
  if (typeof MediaRecorder === "undefined") return null
  for (const mime of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime
    } catch {
      // Not supported here; try the next.
    }
  }
  return null
}

/** `m:ss`, and `h:mm:ss` past an hour. */
export const formatDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const clock = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
  return hours > 0 ? `${hours}:${clock}` : `${minutes}:${String(seconds).padStart(2, "0")}`
}

const stopTracks = (stream: MediaStream): void => {
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // Already stopped.
    }
  }
}

const failureOf = (error: unknown): CaptureFailure => {
  const name = error instanceof Error ? error.name : ""
  if (name === "NotAllowedError" || name === "SecurityError") return "denied"
  if (name === "NotFoundError" || name === "OverconstrainedError") return "unavailable"
  if (name === "NotReadableError" || name === "AbortError") return "busy"
  return "failed"
}

type Phase = "idle" | "requesting" | "recording" | "stopping" | "stopped"

interface Pending {
  readonly sequence: number
  readonly blob: Blob
  readonly durationMs: number
}

export interface StartedCapture {
  readonly id: string
  readonly mime: string
  readonly startedAt: number
}

/**
 * One foreground capture. Nothing happens until `start` is called from a
 * user's action. Every chunk the recorder produces is written in order
 * through the voice service about once a second, so any stop, deliberate or
 * not, leaves a recoverable draft on this device. An explicitly requested
 * live preview may borrow the current stream only while it is recording.
 */
export class VoiceCapture {
  private phase: Phase = "idle"
  // Bumped whenever a request is cancelled or ended, so a permission grant
  // that arrives late is recognised and released untouched.
  private attempt = 0
  private stream: MediaStream | null = null
  private foreground: AbortSignal | undefined

  // The page can freeze before the UI handles its next message. Stop the
  // microphone here while the recorder drains its final local checkpoint.
  private readonly suspend = () => {
    this.autoStop("hidden")
    if (this.stream) stopTracks(this.stream)
  }
  private live = false
  private preview = ""
  private recorder: MediaRecorder | null = null
  private track: MediaStreamTrack | null = null
  private wakeLock: WakeLockSentinel | null = null
  private wakeAttempt = 0
  private ownerId = ""
  private id = ""
  private mime = ""
  private startedAt = 0
  private stoppedAfterMs = 0
  private sequence = 0
  private revision = 0
  private confirmed = 0
  private failed = 0
  private bytes = 0
  private tags: Array<string> = []
  private tagsDirty = false
  private pending: Array<Pending> = []
  private draining = false
  private recorderStopped = false
  private finalizing = false
  /** Set once storage refused a chunk: later chunks are not written out of order. */
  private storageFailed = false
  private interrupt: Interruption | null = null
  private resolveStop: ((draft: DraftSummary | null) => void) | null = null
  private stopPromise: Promise<DraftSummary | null> | null = null
  private stopTimer: ReturnType<typeof setTimeout> | null = null
  private limitTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly writer: VoiceWriter,
    private readonly emit: (event: CaptureEvent) => void
  ) {}

  get state(): Phase {
    return this.phase
  }

  get elapsedMs(): number {
    return this.phase === "recording" || this.phase === "stopping" ? this.elapsedNow() : 0
  }

  get currentId(): string {
    return this.id
  }

  liveSource(id: string): MediaStream | null {
    return this.live && this.id === id && this.phase === "recording" ? this.stream : null
  }

  setPreview(id: string, preview: string) {
    if (this.liveSource(id)) this.preview = preview
  }

  private elapsedNow(): number {
    return Math.max(0, Math.round(performance.now() - this.startedAt))
  }

  /**
   * Asks for the microphone and starts recording. Resolves once the draft
   * exists on this device; rejects with a reason, never with audio.
   */
  async start(ownerId: string, tags: ReadonlyArray<string>, live = false, foreground?: AbortSignal): Promise<StartedCapture> {
    if (foreground?.aborted || document.hidden) throw new CaptureError("cancelled")
    if (this.phase !== "idle" && this.phase !== "stopped") throw new CaptureError("busy")
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new CaptureError("unsupported")
    }
    const attempt = ++this.attempt
    this.phase = "requesting"
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      })
    } catch (error) {
      if (attempt === this.attempt) this.phase = "idle"
      throw new CaptureError(failureOf(error))
    }
    // The request was cancelled while the prompt was open: the stream is released untouched.
    if (attempt !== this.attempt || document.hidden || foreground?.aborted) {
      stopTracks(stream)
      if (attempt === this.attempt) this.phase = "idle"
      throw new CaptureError("cancelled")
    }
    const preferred = pickMimeType()
    let recorder: MediaRecorder
    try {
      recorder = preferred === null ? new MediaRecorder(stream) : new MediaRecorder(stream, { mimeType: preferred })
    } catch {
      stopTracks(stream)
      this.phase = "idle"
      throw new CaptureError("unsupported")
    }
    this.foreground = foreground
    foreground?.addEventListener("abort", this.suspend, { once: true })
    this.stream = stream
    this.recorder = recorder
    this.ownerId = ownerId
    const id = this.id = crypto.randomUUID()
    this.live = live
    this.preview = ""
    this.mime = recorder.mimeType === "" ? (preferred ?? "") : recorder.mimeType
    this.tags = [...tags]
    this.tagsDirty = false
    this.sequence = 0
    this.revision = 0
    this.confirmed = 0
    this.failed = 0
    this.bytes = 0
    this.pending = []
    this.draining = false
    this.recorderStopped = false
    this.finalizing = false
    this.storageFailed = false
    this.interrupt = null
    this.stoppedAfterMs = 0
    const track = stream.getAudioTracks()[0]
    this.track = track ?? null
    track?.addEventListener("ended", this.onTrackEnded)
    recorder.addEventListener("dataavailable", this.onData)
    recorder.addEventListener("stop", this.onRecorderStop)
    recorder.addEventListener("error", this.onRecorderError)
    let item: VoiceItem
    try {
      item = await this.writer.begin(ownerId, {
        id, live,
        createdAt: Date.now(),
        mime: this.mime,
        tags: [...this.tags]
      })
    } catch {
      if (attempt === this.attempt) this.cancelRequest()
      throw new CaptureError("storage")
    }
    if (attempt !== this.attempt || document.hidden || foreground?.aborted || !stream.active) {
      // Another start may already own the recorder. Only discard this empty draft.
      if (attempt === this.attempt) this.cancelRequest()
      await this.writer.discard(ownerId, id, item.revision).catch(() => undefined)
      throw new CaptureError("cancelled")
    }
    this.revision = item.revision
    const startedAt = Date.now()
    this.startedAt = performance.now()
    try {
      recorder.start(CHECKPOINT_MS)
    } catch {
      this.cancelRequest()
      await this.writer.discard(ownerId, id, item.revision).catch(() => undefined)
      throw new CaptureError("failed")
    }
    this.phase = "recording"
    void this.requestWakeLock()
    this.limitTimer = setTimeout(() => this.autoStop("limit"), MAX_DURATION_MS)
    return { id: this.id, mime: this.mime, startedAt }
  }

  /**
   * Stops the recorder and waits until every chunk it produced has been
   * written. `"user"` is a deliberate Stop; any other reason leaves the
   * draft marked interrupted. Resolves null when nothing was recording.
   */
  stop(reason: Interruption | "user"): Promise<DraftSummary | null> {
    if (this.phase === "requesting") {
      this.cancelRequest()
      return Promise.resolve(null)
    }
    if (this.phase !== "recording" && this.phase !== "stopping") return Promise.resolve(null)
    if (this.phase === "stopping") return this.stopPromise ?? Promise.resolve(null)
    if (reason !== "user" && this.interrupt === null) this.interrupt = reason
    this.stoppedAfterMs = this.elapsedNow()
    this.phase = "stopping"
    // Held locally: a recorder that reports its stop at once may finalize
    // before this method returns, and that clears the field.
    const stopped = new Promise<DraftSummary | null>((resolve) => {
      this.resolveStop = resolve
    })
    this.stopPromise = stopped
    const recorder = this.recorder
    const incomplete = () => {
      this.interrupt ??= "recorder-error"
      this.onRecorderStop()
    }
    this.stopTimer = setTimeout(incomplete, STOP_GRACE_MS)
    if (recorder !== null && recorder.state !== "inactive") {
      try {
        recorder.stop()
      } catch {
        incomplete()
      }
    } else incomplete()
    return stopped
  }

  /** The capture itself ended early, so nobody is waiting on a Stop: report it. */
  private autoStop(reason: Interruption): void {
    if (this.phase === "recording") {
      void this.stop(reason).then((draft) => {
        if (draft !== null) this.emit({ _tag: "Interrupted", reason, draft })
      })
    } else if (this.phase === "stopping" && this.interrupt === null) {
      this.interrupt = reason
    }
  }

  /** Invalidates a pending permission request. A grant that arrives after it is released. */
  cancelRequest(): void {
    this.attempt++
    if (this.phase === "requesting") {
      this.teardown()
      this.phase = "idle"
    }
  }

  /** Live tags: written after the chunks ahead of them, so revisions never race. */
  setTags(tags: ReadonlyArray<string>): void {
    if (this.finalizing) return
    this.tags = [...tags]
    if (this.phase === "recording" || this.phase === "stopping") {
      this.tagsDirty = true
      void this.drain()
    }
  }

  /** The page is going away: the microphone is released and the draft is left interrupted. */
  release(): void {
    this.cancelRequest()
    this.autoStop("unmounted")
  }

  private readonly onData = (event: BlobEvent): void => {
    if (this.recorderStopped || (this.phase !== "recording" && this.phase !== "stopping")) return
    if (event.data.size === 0) return
    this.pending.push({ sequence: this.sequence++, blob: event.data, durationMs: this.elapsedNow() })
    void this.drain()
  }

  private readonly onRecorderStop = (): void => {
    if (this.recorderStopped) return
    if (this.phase === "recording") {
      this.autoStop("recorder-error")
      return
    }
    this.recorderStopped = true
    if (this.stopTimer !== null) clearTimeout(this.stopTimer)
    void this.drain()
  }

  private readonly onTrackEnded = (): void => {
    this.autoStop("track-lost")
  }

  private readonly onRecorderError = (): void => {
    this.autoStop("recorder-error")
  }

  /** One writer: chunks go in sequence, each after the one before has been answered. */
  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift()
        if (next === undefined) break
        if (!this.storageFailed) {
          try {
            const data = new Uint8Array(await next.blob.arrayBuffer())
            const item = await this.writer.append(this.ownerId, this.id, next.sequence, data, next.durationMs)
            this.revision = item.revision
            this.confirmed++
            this.bytes += data.byteLength
          } catch {
            this.failed++
            this.storageFailed = true
          }
        } else {
          this.failed++
        }
        this.emit({
          _tag: "Checkpointed",
          sequence: next.sequence,
          durationMs: next.durationMs,
          confirmedChunks: this.confirmed,
          failedChunks: this.failed,
          bytes: this.bytes,
          revision: this.revision
        })
      }
      if (this.tagsDirty && !this.storageFailed) {
        this.tagsDirty = false
        try {
          const item = await this.writer.update(this.ownerId, this.id, { tags: [...this.tags] }, this.revision)
          this.revision = item.revision
        } catch {
          this.storageFailed = true
        }
      }
    } finally {
      this.draining = false
    }
    if (this.pending.length > 0 || (this.tagsDirty && !this.storageFailed)) {
      void this.drain()
      return
    }
    // Storage refused a chunk: keep nothing further out of order, and end the capture.
    if (this.storageFailed && this.phase === "recording") {
      this.autoStop("storage")
      return
    }
    if (this.recorderStopped) void this.finalize()
  }

  private async finalize(): Promise<void> {
    if (this.phase !== "stopping" || this.finalizing) return
    this.finalizing = true
    const durationMs = this.stoppedAfterMs
    const preview = this.preview
    this.teardown()
    const playableMs = !this.bytes ? 0 : await this.writer.audio(this.ownerId, this.id)
      .then(playableDuration, () => 0)
    if (this.storageFailed) this.interrupt = "storage"
    // A short codec tail is normal. Larger gaps require a deliberate review.
    if (!playableMs || playableMs + 250 < durationMs) this.interrupt ??= "recorder-error"
    try {
      // A refused audio chunk need not prevent saving the final tags or timer.
      const item = await this.writer.update(
        this.ownerId, this.id,
        { interrupted: this.interrupt !== null, durationMs, playableMs, tags: this.tags,
          ...(preview ? { transcript: preview } : {}) },
        this.revision
      )
      this.revision = item.revision
    } catch {
      this.interrupt = "storage"
    }
    const interrupted = this.interrupt !== null
    const draft: DraftSummary = {
      id: this.id,
      mime: this.mime,
      durationMs,
      chunks: this.sequence,
      bytes: this.bytes,
      interrupted,
      revision: this.revision,
      complete: !interrupted && this.failed === 0
    }
    this.phase = "stopped"
    const resolve = this.resolveStop
    this.resolveStop = null
    this.stopPromise = null
    resolve?.(draft)
  }

  /** Asks the screen to stay on while the capture is in the foreground. Refusal is fine. */
  private async requestWakeLock(): Promise<void> {
    const attempt = ++this.wakeAttempt
    try {
      if (typeof navigator.wakeLock?.request !== "function") return
      const lock = await navigator.wakeLock.request("screen")
      // The capture ended while the lock was being granted: give it straight back.
      if (attempt !== this.wakeAttempt || this.phase !== "recording") {
        void lock.release().catch(() => undefined)
        return
      }
      this.wakeLock = lock
      lock.addEventListener("release", () => {
        if (this.wakeLock === lock) this.wakeLock = null
      })
    } catch {
      // No wake lock on this device: the capture goes on without one.
    }
  }

  private releaseWakeLock(): void {
    this.wakeAttempt++
    const lock = this.wakeLock
    this.wakeLock = null
    if (lock !== null) void lock.release().catch(() => undefined)
  }

  /** Every track, timer and listener goes, whatever ended the capture. */
  private teardown(): void {
    this.foreground?.removeEventListener("abort", this.suspend)
    this.foreground = undefined
    this.preview = ""
    this.live = false
    if (this.stopTimer !== null) clearTimeout(this.stopTimer)
    if (this.limitTimer !== null) clearTimeout(this.limitTimer)
    this.stopTimer = null
    this.limitTimer = null
    this.track?.removeEventListener("ended", this.onTrackEnded)
    this.track = null
    if (this.recorder !== null) {
      this.recorder.removeEventListener("dataavailable", this.onData)
      this.recorder.removeEventListener("stop", this.onRecorderStop)
      this.recorder.removeEventListener("error", this.onRecorderError)
      this.recorder = null
    }
    if (this.stream !== null) {
      stopTracks(this.stream)
      this.stream = null
    }
    this.releaseWakeLock()
  }
}
