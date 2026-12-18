import { Cause, Effect, Exit, Layer } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { checkHostAccounts } from "./recovery/epoch.ts"
import { syncKeys } from "./sync/keys.ts"
import { workerAnalysis } from "./jobs/voice.ts"
import { Auth } from "../../../packages/auth/src/index.ts"
import { Database } from "../../../packages/database/server/index.ts"
import { Accounts } from "./accounts.ts"
import { ApiConfig } from "./config.ts"
import { HttpServerLive } from "./http/server.ts"
import { StaticFiles } from "./http/static.ts"
import { VoiceApi } from "./voice.ts"

export const MainLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig
    if (existsSync(join(config.dataDirectory, "host-restore"))) {
      yield* Effect.try({
        try: () => checkHostAccounts(config.dataDirectory, syncKeys(config.dataDirectory).recovery),
        catch: () => new Error("Host recovery did not pass preflight. Keep the staged files isolated.")
      })
    }
    // One Auth and one Database instance back both the account reads and the router.
    const accounts = Accounts.layer.pipe(
      Layer.provideMerge(
        Auth.layer({ baseURL: config.baseURL, secret: config.authSecret, dataDirectory: config.dataDirectory }).pipe(
          Layer.provideMerge(Database.layer({ path: config.journalPath }))
        )
      )
    )
    const voice = VoiceApi.layer.pipe(
      Layer.provide(accounts),
      Layer.provide(workerAnalysis({ ffmpeg: config.ffmpeg, whisper: config.whisper, model: config.whisperModel }))
    )
    return HttpServerLive.pipe(
      Layer.provide(accounts),
      Layer.provide(voice),
      Layer.provide(StaticFiles.layer(config.staticDirectory))
    )
  })
)

const program = Layer.launch(MainLive).pipe(Effect.provide(ApiConfig.layer))

// SIGINT and SIGTERM interrupt the program; the layers then stop the server
// and close the database before the process exits.
const shutdown = new AbortController()
process.once("SIGINT", () => shutdown.abort())
process.once("SIGTERM", () => shutdown.abort())

const exit = await Effect.runPromiseExit(program, { signal: shutdown.signal })
if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
  await Effect.runPromise(Effect.logError("Somna API stopped", exit.cause))
  process.exit(1)
}
