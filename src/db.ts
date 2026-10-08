/**
 * Database access.
 *
 * The connection is opened with a read-only role by preference. The query
 * compiler cannot emit a write, but defence that relies on one layer being
 * correct is defence that fails when that layer has a bug — so the database
 * also refuses, independently. `fixtures/schema.sql` creates the role.
 *
 * `statement_timeout` is set per connection: a model-composed aggregate over a
 * join can be accidentally expensive, and a query that will never finish
 * should fail fast rather than hold a connection and a token budget open.
 */
import { Pool } from 'pg';

export interface DbOptions {
  connectionString?: string;
  statementTimeoutMs?: number;
}

export function createPool(opts: DbOptions = {}): Pool {
  const connectionString = opts.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set. Copy .env.example to .env, or pass --db.');
  }

  const pool = new Pool({ connectionString, max: 4 });

  pool.on('connect', client => {
    void client.query(`SET statement_timeout = ${opts.statementTimeoutMs ?? 10_000}`);
    // Belt and braces alongside the read-only role: if the pool is handed a
    // privileged connection string anyway, the session still cannot write.
    void client.query('SET default_transaction_read_only = on');
  });

  return pool;
}
