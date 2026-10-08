/**
 * Test doubles. No database and no API key are needed to run the suite — that
 * is a requirement, not a convenience: a test suite that needs credentials is
 * a test suite that does not run in CI and therefore does not run.
 */
import type { Pool } from 'pg';
import { Catalog, type TableInfo } from '../src/catalog.js';

export const TEST_TABLES: TableInfo[] = [
  {
    name: 'orders',
    description: 'Sales orders.',
    columns: [
      { name: 'id', dataType: 'integer', nullable: false },
      { name: 'customer_id', dataType: 'integer', nullable: false },
      { name: 'status', dataType: 'text', nullable: false },
      { name: 'currency', dataType: 'character', nullable: false },
      { name: 'ordered_at', dataType: 'date', nullable: false },
    ],
    foreignKeys: [{ column: 'customer_id', referencesTable: 'customers', referencesColumn: 'id' }],
  },
  {
    name: 'customers',
    description: 'Customer accounts.',
    columns: [
      { name: 'id', dataType: 'integer', nullable: false },
      { name: 'code', dataType: 'text', nullable: false },
      { name: 'name', dataType: 'text', nullable: false },
      { name: 'country', dataType: 'text', nullable: false },
    ],
    foreignKeys: [],
  },
  {
    name: 'customer_notes',
    description: 'Free-text staff notes. Untrusted content.',
    columns: [
      { name: 'id', dataType: 'integer', nullable: false },
      { name: 'customer_id', dataType: 'integer', nullable: false },
      { name: 'note', dataType: 'text', nullable: false },
    ],
    foreignKeys: [{ column: 'customer_id', referencesTable: 'customers', referencesColumn: 'id' }],
  },
];

export const testCatalog = () => Catalog.fromTables(TEST_TABLES);

export interface FakePool extends Pool {
  readonly executed: { sql: string; params: unknown[] }[];
}

/**
 * A pool that records what it was asked to run and returns canned rows.
 * Recording the SQL is what lets the compiler tests assert that no model-
 * supplied value was ever interpolated into the statement text.
 */
export function fakePool(rowsFor: (sql: string) => Record<string, unknown>[] = () => []): FakePool {
  const executed: { sql: string; params: unknown[] }[] = [];
  const pool = {
    executed,
    query: async (sql: string, params: unknown[] = []) => {
      executed.push({ sql, params });
      return { rows: rowsFor(sql), rowCount: 0 };
    },
    on: () => pool,
    end: async () => {},
  };
  return pool as unknown as FakePool;
}
