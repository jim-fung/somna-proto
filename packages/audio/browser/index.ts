import { Context, Effect, Layer, Queue, Schedule, Schema, Stream } from "effect"
import { Subscription } from "effect/ui"
import { voice } from "../../database/browser/voice.ts"
import {
  CaptureError,
  VoiceCapture,
  type CaptureEvent,
  type CaptureFailure,
  type DraftSummary,
  type Interruption,
  type StartedCapture
} from "./capture.ts"

export {
  CHECKPOINT_MS,
  CaptureError,
  MAX_DURATION_MS,
  VoiceCapture,
  formatDuration,
  pickMimeType,
  type CaptureEvent,
  type CaptureFailure,
  type DraftSummary,
  type Interruption,
  type StartedCapture,
  type VoiceWriter
} from "./capture.ts"

/** Why a capture could not start, or went on no further, as a component's message carries it. */
export const CaptureFailureReason = Schema.Literals([
  "denied",
  "unavailable",
  "unsupported",
  "cancelled",
  "busy",
  "storage",
  "failed"
])

export const InterruptionReason = Schema.Literals([
  "hidden",
  "track-lost",
  "limit",
  "left",
  "unmounted",
  "recorder-error",
  "storage"
])

/** What a stopped capture left on this device. */
export const DraftSummarySchema = Schema.Struct({
  id: Schema.String,
  mime: Schema.String,
  durationMs: Schema.Number,
  chunks: Schema.Number,
  bytes: Schema.Number,
  interrupted: Schema.Boolean,
  revision: Schema.Number,
  complete: Schema.Boolean
})

export const StartedCaptureSchema = Schema.Struct({
  id: Schema.String,
  mime: Schema.String,
  startedAt: Schema.Number
})

export class CaptureFailed extends Schema.TaggedError<CaptureFailed>()("somna/audio/CaptureFailed", {
  reason: CaptureFailureReason
}) {}

const toFailure = (error: unknown): CaptureFailed =>
  new CaptureFailed({ reason: error instanceof CaptureError ? error.reason : "failed" })

/**
 * The one foreground capture of a recording screen. Nothing starts on its
 * own. Built per screen, so when the screen goes away every track, timer
 * and wake lock is released and the draft on this device is left as it was.
 */
export class VoiceCaptureService extends Context.Service<VoiceCaptureService, {
  /** Asks for the microphone and starts. Resolves once the draft exists on this device. */
  readonly start: (ownerId: string, tags: ReadonlyArray<string>, live?: boolean, foreground?: AbortSignal) => Effect.Effect<StartedCapture, CaptureFailed>
  readonly liveSource: (id: string) => MediaStream | null
  readonly setPreview: (id: string, preview: string) => void
  /** Stops and waits for every chunk to be written. Null when nothing was recording. */
  readonly stop: (reason: Interruption | "user") => Effect.Effect<DraftSummary | null>
  readonly setTags: (tags: ReadonlyArray<string>) => Effect.Effect<void>
  readonly cancelRequest: Effect.Effect<void>
  /** Checkpoints and interruptions that arrived on their own, while they happen. */
  readonly events: Stream.Stream<CaptureEvent>
  readonly elapsedMs: Effect.Effect<number>
}>()("somna/audio/Capture") {
  static readonly layer = Layer.effect(
    VoiceCaptureService,
    Effect.gen(function*() {
      let publish: (event: CaptureEvent) => void = () => undefined
      const capture = new VoiceCapture(voice, (event) => publish(event))
      // The screen is going away: the microphone is released at once, and
      // what was captured ends as an interrupted draft on this device.
      yield* Effect.acquireRelease(Effect.void, () => Effect.sync(() => capture.release()))
      const events = Stream.callback<CaptureEvent>(Effect.fnUntraced(function*(queue) {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            publish = (event) => Queue.offerUnsafe(queue, event)
          }),
          () =>
            Effect.sync(() => {
              publish = () => undefined
            })
        )
        yield* Effect.never
      }))
      return VoiceCaptureService.of({
        start: (ownerId, tags, live, foreground) => Effect.tryPromise({ try: () => capture.start(ownerId, tags, live, foreground), catch: toFailure }),
        liveSource: (id) => capture.liveSource(id),
        setPreview: (id, preview) => capture.setPreview(id, preview),
        stop: (reason) => Effect.promise(() => capture.stop(reason)),
        setTags: (tags) => Effect.sync(() => capture.setTags(tags)),
        cancelRequest: Effect.sync(() => capture.cancelRequest()),
        events,
        elapsedMs: Effect.sync(() => capture.elapsedMs)
      })
    })
  )
}

/** A subscription to the capture's own events, mapped into a component's messages. */
export const captureEvents = <Msg>(
  toMessage: (event: CaptureEvent) => Msg
): Subscription.Subscription<Msg, VoiceCaptureService> =>
  Subscription.make("capture-events", [], () =>
    Stream.unwrap(Effect.map(VoiceCaptureService, (capture) => Stream.map(capture.events, toMessage)))
  )

/** The capture's clock, read about once a second. */
export const captureClock = <Msg>(
  tick: (elapsedMs: number) => Msg
): Subscription.Subscription<Msg, VoiceCaptureService> =>
  Subscription.make("capture-clock", [], () =>
    Stream.fromEffectSchedule(
      Effect.flatMap(VoiceCaptureService, (capture) => capture.elapsedMs),
      Schedule.spaced("1 second")
    ).pipe(Stream.map(tick))
  )
