import { join } from "node:path"
import type { Database, Transaction } from "@tursodatabase/database"
import { Clock, Effect, Schema } from "effect"
import { readFileSync } from "node:fs"

export interface Migration {
  readonly name: string
  readonly sql: string
}

export class MigrationFailed extends Schema.TaggedError<MigrationFailed>()("MigrationFailed", {
  migration: Schema.String,
  cause: Schema.Defect()
}) {}

const bookkeeping = `create table if not exists somna_migration (
  name text not null primary key,
  applied_at integer not null
)`

/** Every `.sql` file next to this module, applied in name order. */
export const listMigrations = (directory: string): ReadonlyArray<Migration> =>
  Array.from(new Bun.Glob("*.sql").scanSync({ cwd: directory }))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(directory, name), "utf8") }))

/**
 * Brings the database up to the newest migration. Each migration runs with its
 * bookkeeping row in one immediate transaction, so a migration that fails
 * halfway leaves nothing behind and the next start retries it.
 */
export const migrate = Effect.fn("Database.migrate")(function* (database: Database) {
  yield* Effect.tryPromise({
    try: () => database.exec(bookkeeping),
    catch: (cause) => new MigrationFailed({ migration: "somna_migration", cause })
  })
  const rows = yield* Effect.tryPromise({
    try: () => database.all("select name from somna_migration"),
    catch: (cause) => new MigrationFailed({ migration: "somna_migration", cause })
  })
  const applied = new Set(rows.map((row) => String(row.name)))
  const fresh: Array<string> = []
  for (const migration of listMigrations(join(import.meta.dir, "migrations"))) {
    if (applied.has(migration.name)) continue
    yield* apply(database, migration)
    fresh.push(migration.name)
  }
  return fresh
})

const apply = Effect.fn("Database.apply")(function* (database: Database, migration: Migration) {
  const appliedAt = yield* Clock.currentTimeMillis
  const run = database.transactionAsync(async (txn: Transaction, migration: Migration) => {
    await txn.exec(migration.sql)
    await txn.run("insert into somna_migration (name, applied_at) values (?, ?)", [
      migration.name,
      appliedAt
    ])
  }).immediate
  yield* Effect.tryPromise({
    try: () => run(migration),
    catch: (cause) => new MigrationFailed({ migration: migration.name, cause })
  })
})
