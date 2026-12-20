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
  /** Plain HTTP is deliberately confined to loopback. */
  readonly host: string
  readonly tls?: { readonly cert: Buffer; readonly key: Buffer }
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
 *   SOMNA_ORIGIN         explicit HTTPS origin for directly trusted TLS or a local reverse proxy, or
 *                        http://somna-lab[-name].localhost:<port> for one named journal on loopback
 *   SOMNA_HOST           bind address, loopback unless explicitly set with a certificate and key
 *   SOMNA_TLS_CERT       PEM file for direct HTTPS
 *   SOMNA_TLS_KEY        matching key file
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
      const host = yield* Config.String("SOMNA_HOST").pipe(Config.withDefault("127.0.0.1"))
      const origin = yield* Config.String("SOMNA_ORIGIN").pipe(Config.withDefault(`http://localhost:${port}`))
      const cert = yield* Config.String("SOMNA_TLS_CERT").pipe(Config.withDefault(""))
      const key = yield* Config.String("SOMNA_TLS_KEY").pipe(Config.withDefault(""))
      // Plain HTTP is confined to names that always mean this machine: localhost itself, or one
      // named journal under it. A session cookie belongs to a host name, never to a port, so
      // journals that differ only by port on localhost replace each other's sign-in; a name of
      // its own keeps each one apart. Nothing is accepted beyond the single origin named here.
      const lab = new RegExp(`^http://somna-lab(?:-[a-z0-9]{1,24})?\\.localhost:${port}$`).test(origin)
      if (!URL.canParse(origin) || new URL(origin).origin !== origin ||
        (!origin.startsWith("https://") && origin !== `http://localhost:${port}` && !lab)) {
        return yield* new InvalidConfig({
          key: "SOMNA_ORIGIN",
          reason: "expected a single HTTPS origin, http://localhost:<port> or http://somna-lab[-name].localhost:<port>"
        })
      }
      if (!!cert !== !!key || (host !== "127.0.0.1" && !cert) || (cert && !origin.startsWith("https://"))) {
        return yield* new InvalidConfig({ key: "SOMNA_HOST", reason: "non-loopback requires HTTPS, certificate and key" })
      }
      const tls = cert ? yield* Effect.try({
        try: () => ({ cert: readFileSync(cert), key: readFileSync(key) }),
        catch: () => new InvalidConfig({ key: "SOMNA_TLS_CERT", reason: "could not read certificate or key" })
      }) : undefined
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
        host, baseURL: origin,
        ...(tls ? { tls } : {}),
        dataDirectory,
        journalPath: join(dataDirectory, "journal.db"),
        staticDirectory: join(repository, "dist"),
        authSecret,
        origin,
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
