import { Effect, Queue, Schema, Stream } from "effect"
import { Subscription } from "effect/ui"
import { VoiceCaptureService } from "../../../../packages/audio/browser/index.ts"
import { voice } from "../../../../packages/database/browser/voice.ts"
import { VOICE_CONSENT, voiceRecipient } from "../../../../packages/domain/src/processing.ts"
import { DREAM_LIMITS } from "../../../../packages/domain/src/dream.ts"
import { requireOwner, send } from "../review/Analysis.ts"
import { beginHistory } from "./LiveHistory.ts"

const Uuid = Schema.String.check(Schema.isUUID(4))
const Grant = Schema.Struct({ token: Uuid, attempt: Uuid, until: Schema.Int })
const Frame = Schema.Struct({ sequence: Schema.Int, transcript: Schema.NullOr(Schema.String) })
const Closed = Schema.Struct({ closed: Schema.Literal(true), frames: Schema.Int })
const windowMs = 6_000

/** Borrow the active track. A separate encoder makes each window independently
 * decodable. Stopping the preview must never stop or restart the local recorder. */
function listen(ownerId: string, id: string, mime: string, startedAt: number, previous: string, source: () => MediaStream | null,
  display: (value: string) => void, unavailable: () => void) {
  const controller = new AbortController()
  const { signal } = controller
  const headers = { "X-Somna-Owner": ownerId, "X-Somna-Recording": id, "X-Somna-Mode": "transcribe" }
  let history: ReturnType<typeof beginHistory>
  let token = ""
  let recorder: MediaRecorder | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlight = false
  let words = previous
  const close = () => {
    if (signal.aborted) return
    controller.abort()
    clearTimeout(timer)
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null
      if (recorder.state === "recording") recorder.stop()
    }
    if (!token) return
    // Close only, never send a partial window or retry a lost frame.
    void send("/api/voice/live/end", AbortSignal.timeout(5_000), {
      method: "POST", keepalive: true, headers: { ...headers, "X-Somna-Attempt": token }
    }).then((response) => {
      if (history && Schema.is(Closed)(response)) history.save(true)
    }).catch(() => undefined)
  }
  const fail = () => {
    if (signal.aborted) return
    close()
    unavailable()
  }
  function active() {
    signal.throwIfAborted()
    requireOwner(ownerId)
    const stream = source()
    if (!stream?.active || document.hidden || !navigator.onLine) throw new Error("Live preview stopped")
    return stream
  }
  async function submit(data: Blob, from: number) {
    active()
    if (inFlight || !data.size || data.size > 1024 * 1024) throw new Error("Live preview unavailable")
    inFlight = true
    const sequence = history.frames.length
    const frame = { from, to: Date.now(), received: false }
    history.frames.push(frame)
    history.save()
    const result = Schema.decodeUnknownSync(Frame)(await send("/api/voice/live/frame", signal, {
      method: "POST", body: data, headers: {
        ...headers, "Content-Type": data.type, "X-Somna-Attempt": token, "X-Somna-Sequence": String(sequence)
      }
    }))
    active()
    if (result.sequence !== sequence) throw new Error("Unexpected live response")
    frame.received = true
    history.save()
    inFlight = false
    const text = result.transcript?.trim()
    if (text) {
      words = (words + " " + text).trim()
      if (words.length > DREAM_LIMITS.textMaxLength) throw new Error("Live preview full")
      display(words)
    }
  }
  function recordWindow() {
    try {
      const current = recorder = new MediaRecorder(active(), mime ? { mimeType: mime } : {})
      const parts: Blob[] = []
      const from = Date.now()
      current.ondataavailable = ({ data }) => parts.push(data)
      current.onerror = fail
      current.onstop = () => {
        if (signal.aborted) return
        void submit(new Blob(parts, { type: current.mimeType || mime }), from).catch(fail)
        recordWindow()
      }
      current.start()
      timer = setTimeout(() => {
        if (current.state === "recording") current.stop()
        else fail()
      }, windowMs)
    } catch { fail() }
  }
  async function start() {
    active()
    const item = await voice.get(ownerId, id)
    if (item?.state !== "draft" || !item.analysisUntil || item.analysisUntil <= Date.now()) throw new Error("No live draft")
    active()
    const recipient = voiceRecipient(location.origin, "transcribe")
    const grant = Schema.decodeUnknownSync(Grant)(await send("/api/voice/live/start", signal, { method: "POST",
      headers: { ...headers, "X-Somna-Until": String(item.analysisUntil), "X-Somna-Consent": VOICE_CONSENT,
        "X-Somna-Recipient": recipient } }))
    token = grant.token
    active()
    if (grant.until !== item.analysisUntil || grant.until <= Date.now()) throw new Error("Invalid live cutoff")
    history = beginHistory(ownerId, id, startedAt, grant.attempt, grant.until, recipient)
    // Each grant starts a fresh encoder. No stored audio is read or replayed.
    recordWindow()
  }
  window.addEventListener("offline", fail, { signal })
  window.addEventListener("pagehide", close, { signal })
  document.addEventListener("visibilitychange", () => { if (document.hidden) close() }, { signal })
  void start().catch(fail)
  return close
}

export const livePreview = <M>(ownerId: string, id: string, mime: string, startedAt: number, interval: number, previous: string, update: (words: string | null) => M) =>
  Subscription.make("voice-live", [ownerId, id, mime, interval] as const, () =>
    Stream.callback<M, never, VoiceCaptureService>(Effect.fnUntraced(function*(queue) {
      const capture = yield* VoiceCaptureService
      yield* Effect.acquireRelease(Effect.sync(() =>
        listen(ownerId, id, mime, startedAt, previous, () => capture.liveSource(id), (words) => {
          capture.setPreview(id, words)
          Queue.offerUnsafe(queue, update(words))
        }, () => Queue.offerUnsafe(queue, update(null)))
      ), (close) => Effect.sync(close))
      yield* Effect.never
    })))
