import type { Database, Transaction } from "@tursodatabase/database"
import {
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type Kysely,
  type QueryResult,
  type TransactionSettings
} from "kysely"

/** The database or an open transaction handle: both prepare statements. */
type Executor = Pick<Database, "prepare">

/** Passed to the transaction callback when Kysely asks for a rollback. */
const ROLLBACK = Symbol("somna.database.rollback")

/**
 * One Kysely connection over the embedded Turso database. Statements outside a
 * transaction run on the database; inside one they run on the transaction handle
 * that `transactionAsync` hands out, which owns the connection until it ends.
 */
class TursoConnection implements DatabaseConnection {
  private executor: Executor
  private transaction: { readonly commit: () => Promise<void>; readonly rollback: () => Promise<void> } | null = null

  constructor(private readonly database: Database) {
    this.executor = database
  }

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const statement = await this.executor.prepare(compiled.sql)
    try {
      if (statement.reader) {
        const rows = await statement.all(...compiled.parameters)
        return { rows: rows as R[] }
      }
      const { changes, lastInsertRowid } = await statement.run(...compiled.parameters)
      return {
        rows: [],
        numAffectedRows: BigInt(changes),
        numChangedRows: BigInt(changes),
        insertId: BigInt(lastInsertRowid)
      }
    } finally {
      statement.close()
    }
  }

  async *streamQuery<R>(compiled: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
    yield await this.executeQuery<R>(compiled)
  }

  async begin(): Promise<void> {
    if (this.transaction !== null) throw new Error("A transaction is already open on this connection")
    let entered: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let commit: () => void = () => {}
    let rollback: (reason: unknown) => void = () => {}
    // The wrapper holds the connection until the callback's promise settles.
    const finished = this.database.transactionAsync((txn: Transaction) => new Promise<void>((resolve, reject) => {
      commit = resolve
      rollback = reject
      this.executor = txn
      entered()
    })).immediate()
    // BEGIN can fail before the callback runs; then `finished` rejects first and
    // the caller sees that error instead of waiting forever for `started`.
    await Promise.race([
      started,
      finished.then(
        () => {
          throw new Error("Transaction ended before it began")
        },
        (reason: unknown) => {
          throw reason
        }
      )
    ])
    this.transaction = {
      commit: async () => {
        commit()
        await finished
      },
      rollback: async () => {
        rollback(ROLLBACK)
        try {
          await finished
        } catch (reason) {
          if (reason !== ROLLBACK) throw reason
        }
      }
    }
  }

  async commit(): Promise<void> {
    const transaction = this.transaction
    if (transaction === null) return
    this.transaction = null
    this.executor = this.database
    await transaction.commit()
  }

  async rollback(): Promise<void> {
    const transaction = this.transaction
    if (transaction === null) return
    this.transaction = null
    this.executor = this.database
    await transaction.rollback()
  }
}

class TursoDriver implements Driver {
  constructor(private readonly database: Database) {}

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return new TursoConnection(this.database)
  }

  async beginTransaction(connection: DatabaseConnection, _settings: TransactionSettings): Promise<void> {
    await (connection as TursoConnection).begin()
  }

  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await (connection as TursoConnection).commit()
  }

  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await (connection as TursoConnection).rollback()
  }

  async releaseConnection(connection: DatabaseConnection): Promise<void> {
    // Kysely releases a connection without rolling back when a callback fails
    // after it has already rolled back, so make sure nothing stays open.
    await (connection as TursoConnection).rollback()
  }

  async destroy(): Promise<void> {
    // The Database service owns the handle and closes it when its layer ends.
  }
}

/**
 * Kysely dialect for the promise API of `@tursodatabase/database` (embedded
 * Turso under Bun). SQLite semantics: no booleans or dates, parameter binding
 * with `?` placeholders.
 */
export class TursoDialect implements Dialect {
  constructor(private readonly database: Database) {}

  createDriver(): Driver {
    return new TursoDriver(this.database)
  }

  createAdapter(): SqliteAdapter {
    return new SqliteAdapter()
  }

  createIntrospector(db: Kysely<any>): SqliteIntrospector {
    return new SqliteIntrospector(db)
  }

  createQueryCompiler(): SqliteQueryCompiler {
    return new SqliteQueryCompiler()
  }
}
