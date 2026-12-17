import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const repository = resolve(import.meta.dir, "..", "..", "..")
export const DEFAULT_PORT = 4173

export class InvalidConfig extends Schema.TaggedError<InvalidConfig>()("InvalidConfig", {
  key: Schema.String,
  reason: Schema.String,
  cause: Schema.optionalKey(Schema.Defect())
}) {}

export interface ApiConfigService {
  readonly port: number
  /** Loopback only. The app is reached as http://localhost:<port>. */
  readonly host: "127.0.0.1"
  readonly baseURL: string
  /** Local state: the embedded databases and the generated development secret. */
  readonly dataDirectory: string
  readonly journalPath: string
  /** The built client, served for everything outside /api. */
  readonly staticDirectory: string
  readonly authSecret: Redacted.Redacted<string>
  /** The one origin a browser request may come from. */
  readonly origin: string
  /** Local tools for voice analysis: the decoder, the speech recogniser and its model file. */
  readonly ffmpeg: string
  readonly whisper: string
  readonly whisperModel: string
}

/**
 * Process settings from the environment:
 *   PORT                 listening port, default 4173
 *   SOMNA_DATA_DIR       where local state lives, default <repo>/.somna
 *   BETTER_AUTH_SECRET   session secret; generated and kept in the data directory when unset
 *   SOMNA_WHISPER_MODEL  whisper model file, default <repo>/.somna/models/ggml-small.bin;
 *                        a relative path is taken from the repository root
 */
export class ApiConfig extends Context.Service<ApiConfig, ApiConfigService>()("@somna/api/Config") {
  static readonly layer = Layer.effect(
    ApiConfig,
    Effect.gen(function* () {
      const port = yield* Config.Number("PORT").pipe(Config.withDefault(DEFAULT_PORT))
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        return yield* new InvalidConfig({ key: "PORT", reason: "expected an integer between 1024 and 65535" })
      }
      const dataDirectory = resolve(
        yield* Config.String("SOMNA_DATA_DIR").pipe(Config.withDefault(join(repository, ".somna")))
      )
      const fromEnvironment = yield* Config.option(Config.Redacted("BETTER_AUTH_SECRET"))
      const authSecret = Option.isSome(fromEnvironment)
        ? fromEnvironment.value
        : yield* developmentSecret(dataDirectory)

      const whisperModel = resolve(
        repository,
        yield* Config.String("SOMNA_WHISPER_MODEL").pipe(Config.withDefault(join(".somna", "models", "ggml-small.bin")))
      )

      return ApiConfig.of({
        port,
        host: "127.0.0.1",
        baseURL: `http://localhost:${port}`,
        dataDirectory,
        journalPath: join(dataDirectory, "journal.db"),
        staticDirectory: join(repository, "dist"),
        authSecret,
        origin: `http://localhost:${port}`,
        ffmpeg: Bun.which("ffmpeg") ?? "/opt/homebrew/bin/ffmpeg",
        whisper: Bun.which("whisper-cli") ?? "/opt/homebrew/bin/whisper-cli",
        whisperModel
      })
    })
  )
}

/**
 * A secret that survives restarts, so sessions opened during development stay
 * valid when the server is rebuilt or relaunched.
 */
const developmentSecret = Effect.fn("ApiConfig.developmentSecret")(function* (directory: string) {
  const file = join(directory, "auth-secret")
  const existing = yield* Effect.option(
    Effect.try({ try: () => readFileSync(file, "utf8").trim(), catch: () => undefined })
  )
  if (Option.isSome(existing) && existing.value.length >= 32) return Redacted.make(existing.value)

  const secret = randomBytes(32).toString("hex")
  yield* Effect.try({
    try: () => {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(file, `${secret}\n`, { mode: 0o600 })
    },
    catch: (cause) => new InvalidConfig({ key: "BETTER_AUTH_SECRET", reason: "could not write the development secret", cause })
  })
  return Redacted.make(secret)
})
