import { describe, it, expect } from 'vitest';
import { compile } from '../src/query/compile.js';
import { querySpecSchema, MAX_ROWS } from '../src/query/spec.js';
import { testCatalog } from './helpers.js';

const catalog = testCatalog();
const c = (spec: unknown) => compile(querySpecSchema.parse(spec), catalog);

describe('allowlist', () => {
  it('refuses a table that is not exposed, even though it exists in a real database', () => {
    expect(() => c({ table: 'pg_shadow' })).toThrow(/Unknown table/);
  });

  it('refuses a table smuggled in through a join', () => {
    expect(() => c({
      table: 'orders',
      joins: [{ table: 'information_schema.tables', left: 'id', right: 'id' }],
    })).toThrow(/Unknown table/);
  });

  it('refuses a column that does not exist, and says to describe the table first', () => {
    expect(() => c({ table: 'orders', columns: ['total_profit'] }))
      .toThrow(/describe_data_source/);
  });

  it('refuses an unknown alias rather than guessing which table was meant', () => {
    expect(() => c({ table: 'orders', columns: ['t7.status'] })).toThrow(/Unknown table alias/);
  });
});

describe('parameterisation', () => {
  it('never puts a filter value into the SQL text', () => {
    const evil = "'; DROP TABLE orders; --";
    const { sql, params } = c({
      table: 'orders',
      filters: [{ column: 'status', op: 'eq', value: evil }],
    });
    expect(sql).not.toContain('DROP');
    expect(sql).not.toContain(evil);
    expect(params).toContain(evil);
    expect(sql).toMatch(/"t0"\."status" = \$1/);
  });

  it('binds an IN list as a single array parameter', () => {
    const { sql, params } = c({
      table: 'orders',
      filters: [{ column: 'status', op: 'in', values: ['shipped', 'draft'] }],
    });
    expect(sql).toMatch(/= ANY\(\$1::text\[\]\)/);
    expect(params[0]).toEqual(['shipped', 'draft']);
  });

  it('escapes LIKE metacharacters so a literal % is not a wildcard', () => {
    const { params } = c({
      table: 'customers',
      filters: [{ column: 'name', op: 'contains', value: '50%_off' }],
    });
    expect(params[0]).toBe('%50\\%\\_off%');
  });

  it('compares dates and numbers against the column type, not as text', () => {
    // A ::text cast on the column would make '9' sort above '10'.
    const { sql } = c({
      table: 'orders',
      filters: [{ column: 'ordered_at', op: 'gte', value: '2026-01-01' }],
    });
    expect(sql).toMatch(/"t0"\."ordered_at" >= \$1/);
    expect(sql).not.toContain('ordered_at"::text');
  });
});

describe('statement shape', () => {
  it('only ever emits a SELECT', () => {
    const { sql } = c({ table: 'orders' });
    expect(sql.trimStart().startsWith('SELECT')).toBe(true);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|COPY)\b/i);
  });

  it('always applies a limit, and caps whatever the model asked for', () => {
    const { sql, params } = c({ table: 'orders', limit: MAX_ROWS });
    expect(sql).toMatch(/LIMIT \$\d+/);
    // limit + 1 is requested so truncation is detectable without a COUNT.
    expect(params.at(-1)).toBe(MAX_ROWS + 1);
  });

  it('rejects a limit above the maximum at the schema boundary', () => {
    expect(() => querySpecSchema.parse({ table: 'orders', limit: 10_000 })).toThrow();
  });
});

describe('joins', () => {
  it('aliases joined tables in order and resolves across them', () => {
    const { sql } = c({
      table: 'orders',
      columns: ['id', 't1.name'],
      joins: [{ table: 'customers', left: 'customer_id', right: 'id', kind: 'inner' }],
    });
    expect(sql).toMatch(/INNER JOIN "customers" AS "t1" ON "t0"\."customer_id" = "t1"\."id"/);
    expect(sql).toMatch(/"t1"\."name"/);
  });

  it('refuses a join whose left side is a table not yet added', () => {
    expect(() => c({
      table: 'orders',
      joins: [
        { table: 'customers', left: 't2.id', right: 'id' },
        { table: 'customer_notes', left: 'id', right: 'customer_id' },
      ],
    })).toThrow(/not in the query yet/);
  });
});

describe('aggregates', () => {
  it('groups and aggregates with the requested aliases', () => {
    const { sql } = c({
      table: 'orders',
      groupBy: ['currency'],
      aggregates: [{ op: 'count', column: '*', alias: 'order_count' }],
    });
    expect(sql).toMatch(/COUNT\(\*\) AS "order_count"/);
    expect(sql).toMatch(/GROUP BY "t0"\."currency"/);
  });

  it('refuses columns and aggregates together instead of emitting invalid SQL', () => {
    expect(() => c({
      table: 'orders',
      columns: ['status'],
      aggregates: [{ op: 'count', column: '*', alias: 'n' }],
    })).toThrow(/either "columns" or "aggregates"/);
  });

  it('only lets count take a star', () => {
    expect(() => c({
      table: 'orders',
      aggregates: [{ op: 'sum', column: '*', alias: 'total' }],
    })).toThrow(/only "count" accepts/);
  });
});
