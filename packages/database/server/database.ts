import { connect, type Database as TursoDatabase } from "@tursodatabase/database"
import { Context, Effect, Layer, Schema } from "effect"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Kysely } from "kysely"
import { TursoDialect } from "./dialect.ts"
import { migrate, MigrationFailed } from "./migrations.ts"
import type { DatabaseSchema } from "./schema.ts"

export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {
  operation: Schema.String,
  cause: Schema.Defect()
}) {}

export interface DatabaseService {
  /** Kysely over the one live connection; shared with Better Auth. */
  readonly kysely: Kysely<DatabaseSchema>
  /** Migrations this open applied, in order. Empty when the file was current. */
  readonly appliedMigrations: ReadonlyArray<string>
}

/**
 * The one embedded Turso connection a process opens. Opening runs pending
 * migrations before anyone can query, and closing the layer closes the handle.
 */
export class Database extends Context.Service<Database, DatabaseService>()("@somna/database/server") {
  static readonly layer = (options: { readonly path: string }) =>
    Layer.effect(
      Database,
      Effect.gen(function* () {
        mkdirSync(dirname(options.path), { recursive: true, mode: 0o700 })
        const turso = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => connect(options.path),
            catch: (cause) => new DatabaseError({ operation: "open", cause })
          }),
          (database) => Effect.ignore(Effect.promise(() => database.close()))
        )
        const appliedMigrations = yield* migrate(turso)
        return Database.of({
          kysely: new Kysely<DatabaseSchema>({ dialect: new TursoDialect(turso) }),
          appliedMigrations
        })
      })
    )
}

export { MigrationFailed }
export type { TursoDatabase }
