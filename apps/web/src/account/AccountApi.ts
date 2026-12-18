import { privateSignal } from "./Privacy.ts"
import { Effect, Redacted, Schema } from "effect"

/** One installation signed in to the account, as the account service lists it. */
export const Device = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  current: Schema.Boolean,
  lastSeen: Schema.Number,
  /** `lock` signs the device out when it next asks; `erase` also removes what it holds. */
  status: Schema.Literals(["active", "lock", "erase"]),
  /** True once the device itself confirmed a lock or an erase. */
  acknowledged: Schema.Boolean
})
export type Device = typeof Device.Type

const DevicesReply = Schema.Struct({ devices: Schema.Array(Device) })

export const DeviceFailure = Schema.Literals(["credentials", "forbidden", "rateLimited", "unknown"])
export type DeviceFailure = typeof DeviceFailure.Type

/** The account service answered and refused. */
export class AccountRefused extends Schema.TaggedError<AccountRefused>()("somna/account/Refused", {
  reason: DeviceFailure
}) {}

/**
 * The request may or may not have arrived: no connection, no answer in time,
 * or the service too busy. The caller must not assume either way.
 */
export class AccountUnavailable extends Schema.TaggedError<AccountUnavailable>()("somna/account/Unavailable", {}) {}

type Failure = AccountRefused | AccountUnavailable

const unavailable = () => new AccountUnavailable()

interface Request {
  readonly path: string
  readonly body?: unknown
  /**
   * A request that must not be cut short when the page conceals itself. The
   * deletion request pauses this phone before it is sent, and that pause
   * conceals the page; the request still has to reach the server.
   */
  readonly throughPause?: boolean
}

/** Same-origin JSON with the session cookie. The owner header never lets a request act for another account. */
const send = (ownerId: string, request: Request) =>
  Effect.tryPromise(() =>
    fetch(request.path, {
      method: request.body === undefined ? "GET" : "POST",
      headers: {
        ...(request.body === undefined ? {} : { "content-type": "application/json" }),
        "X-Somna-Owner": ownerId
      },
      credentials: "same-origin",
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: request.throughPause === true
        ? AbortSignal.timeout(30_000)
        : AbortSignal.any([privateSignal(), AbortSignal.timeout(10_000)])
    })
  ).pipe(Effect.catch(() => Effect.fail(unavailable())))

const codeOf = (value: unknown): string =>
  typeof value === "object" && value !== null && "code" in value && typeof value.code === "string" ? value.code : ""

const failureOf = (response: Response): Effect.Effect<Failure, never> =>
  Effect.map(
    Effect.tryPromise(() => response.json()).pipe(Effect.catch(() => Effect.succeed(undefined))),
    (value): Failure => {
      const code = codeOf(value)
      if (response.status === 401 || code === "not_signed_in") return new AccountRefused({ reason: "credentials" })
      if (response.status === 403) return new AccountRefused({ reason: "forbidden" })
      if (response.status === 429) return new AccountRefused({ reason: "rateLimited" })
      if (response.status >= 500) return unavailable()
      return new AccountRefused({ reason: "unknown" })
    }
  )

const answer = (response: Response): Effect.Effect<void, Failure> =>
  response.ok ? Effect.void : Effect.flatMap(failureOf(response), (failure) => Effect.fail(failure))

export const listDevices = (ownerId: string): Effect.Effect<ReadonlyArray<Device>, Failure> =>
  send(ownerId, { path: "/api/account/devices" }).pipe(
    Effect.flatMap((response) =>
      response.ok
        ? Effect.tryPromise(() => response.json()).pipe(
            Effect.catch(() => Effect.fail(unavailable())),
            Effect.flatMap((value) =>
              Effect.try({
                try: () => Schema.decodeUnknownSync(DevicesReply)(value).devices,
                catch: unavailable
              })
            )
          )
        : Effect.flatMap(failureOf(response), (failure) => Effect.fail(failure))
    )
  )

/** A label of 1 to 48 characters, generic rather than personal. */
export const renameDevice = (ownerId: string, id: string, label: string): Effect.Effect<void, Failure> =>
  send(ownerId, { path: "/api/account/rename", body: { id, label } }).pipe(Effect.flatMap(answer))

/** `id` locks one other device; left out, every other device. */
export const revokeDevices = (ownerId: string, id: string | null): Effect.Effect<void, Failure> =>
  send(ownerId, { path: "/api/account/revoke", body: id === null ? { others: true } : { id } }).pipe(Effect.flatMap(answer))

/**
 * Deletes the account and everything it holds. Sent only after a password and
 * a separate confirmation, and only once for a `request` reference: the
 * caller writes that reference to this phone before calling, so a lost reply
 * is settled by asking the status, never by sending again. A 2xx or 202
 * means the closure is under way; `AccountUnavailable` means it may or may
 * not have been received.
 */
export const closeAccount = (
  ownerId: string,
  password: Redacted.Redacted<string>,
  identity: { request: string; deviceId: string; revision: number }
): Effect.Effect<void, Failure> =>
  send(ownerId, {
    path: "/api/account/close",
    body: { password: Redacted.value(password), confirm: true, ...identity },
    throughPause: true
  }).pipe(Effect.flatMap(answer))
