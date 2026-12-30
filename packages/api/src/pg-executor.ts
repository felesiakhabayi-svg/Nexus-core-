import { Pool, type PoolClient } from "pg";
import type { SqlConnection, SqlResult, TransactionalSqlExecutor } from "../../db/src/postgres-repository.js";

/**
 * Small parameterized-query adapter used by the API's server-side repository.
 * The pool must use a private database connection string and must never be
 * exposed to browser/mobile clients.
 */
export class PgExecutor implements TransactionalSqlExecutor {
  constructor(private readonly pool: Pool) {}

  async query<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = []
  ): Promise<SqlResult<Row>> {
    const result = await this.pool.query(sql, [...params]);
    return { rows: result.rows as unknown as Row[] };
  }

  async transaction<T>(work: (connection: SqlConnection) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("begin");
      const connection: SqlConnection = {
        query: async <Row = Record<string, unknown>>(
          sql: string,
          params: readonly unknown[] = []
        ): Promise<SqlResult<Row>> => {
          const result = await client.query(sql, [...params]);
          return { rows: result.rows as unknown as Row[] };
        }
      };
      const value = await work(connection);
      await client.query("commit");
      return value;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        // Preserve the original transaction error; release() discards broken clients.
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
