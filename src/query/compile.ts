/**
 * QuerySpec → one parameterised SELECT.
 *
 * The contract this file keeps:
 *
 *   · Every identifier that reaches the SQL string has been resolved through
 *     the catalog. Nothing from the model is interpolated as an identifier
 *     without that check.
 *   · Every value is a bound parameter. There is no path by which a model-
 *     supplied value becomes SQL text.
 *   · The statement is always a SELECT with a LIMIT. There is no branch that
 *     emits INSERT, UPDATE, DELETE or DDL, so "read-only" is a property of the
 *     code rather than a promise in a prompt.
 *
 * Tables are aliased t0 (the base table) and t1..tN (joins, in order). The
 * model addresses columns as `t0.column`, or bare — a bare column resolves
 * against t0. That convention is in the tool description, and the resolver
 * below rejects anything that does not match it, which is more useful than
 * silently picking a table for an ambiguous name.
 */
import { Catalog } from '../catalog.js';
import {
  type QuerySpec, type Filter, MAX_ROWS,
} from './spec.js';

export interface CompiledQuery {
  sql: string;
  params: unknown[];
  /** Column labels in result order, so the CSV writer need not re-derive them. */
  labels: string[];
}

/** Postgres identifier quoting. Belt and braces: the catalog has already
 *  vetted the name, but quoting means a legal-but-odd column name still works
 *  and a hypothetical allowlist mistake cannot break out of the identifier. */
const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

const DEFAULT_LIMIT = 50;

class Resolver {
  /** alias → table name */
  readonly aliases = new Map<string, string>();

  constructor(private catalog: Catalog, baseTable: string, joins: QuerySpec['joins']) {
    this.aliases.set('t0', baseTable);
    (joins ?? []).forEach((j, i) => this.aliases.set(`t${i + 1}`, j.table));
  }

  /**
   * Turns `t2.status` or `status` into a quoted, verified `"t2"."status"`.
   * Throws on an unknown alias or an unknown column — both are the model's
   * mistake to correct on the next round, and the error text tells it how.
   */
  resolve(ref: string): string {
    const parts = ref.split('.');
    if (parts.length > 2) {
      throw new Error(`Malformed column reference "${ref}". Use "t0.column" or "column".`);
    }
    const [alias, column] = parts.length === 2 ? parts : ['t0', parts[0]];
    const table = this.aliases.get(alias);
    if (!table) {
      throw new Error(
        `Unknown table alias "${alias}". The base table is t0; joined tables are t1, t2, t3 in the order you listed them.`,
      );
    }
    this.catalog.assertColumn(table, column);
    return `${q(alias)}.${q(column)}`;
  }

  /** `count` is the one aggregate allowed to take `*`. */
  resolveAggregate(ref: string): string {
    return ref === '*' ? '*' : this.resolve(ref);
  }
}

function compileFilter(f: Filter, r: Resolver, params: unknown[]): string {
  const col = r.resolve(f.column);
  const bind = (v: unknown) => `$${params.push(v)}`;

  switch (f.op) {
    case 'is_null':  return `${col} IS NULL`;
    case 'not_null': return `${col} IS NOT NULL`;

    case 'in': {
      if (!f.values?.length) {
        throw new Error(`Filter on "${f.column}" uses op "in" but sent no "values" array.`);
      }
      // One array parameter rather than an expanded list: the parameter count
      // stays constant, so a 100-value filter cannot blow the bind limit.
      return `${col}::text = ANY(${bind(f.values)}::text[])`;
    }

    case 'contains': {
      if (f.value === undefined) throw new Error(`Filter on "${f.column}" uses op "contains" but sent no "value".`);
      // Escape the LIKE metacharacters so a user searching for "50%" is not
      // silently given a wildcard match.
      const escaped = f.value.replace(/([\\%_])/g, '\\$1');
      return `${col}::text ILIKE ${bind(`%${escaped}%`)}`;
    }

    default: {
      if (f.value === undefined) {
        throw new Error(`Filter on "${f.column}" uses op "${f.op}" but sent no "value".`);
      }
      const op = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[f.op];
      // No cast. The driver sends the parameter with an unspecified type, so
      // Postgres infers it from the column — '2026-01-01' against a date
      // column compares as a date, '50' against numeric compares as a number.
      // Casting the column to text instead would make "> 9" beat "> 10".
      return `${col} ${op} ${bind(f.value)}`;
    }
  }
}

export function compile(spec: QuerySpec, catalog: Catalog): CompiledQuery {
  if (!catalog.has(spec.table)) {
    throw new Error(
      `Unknown table "${spec.table}". Call list_data_sources to see what exists; only allowlisted tables are readable.`,
    );
  }
  for (const j of spec.joins ?? []) {
    if (!catalog.has(j.table)) {
      throw new Error(`Unknown table "${j.table}" in joins. Only allowlisted tables are readable.`);
    }
  }

  const r = new Resolver(catalog, spec.table, spec.joins);
  const params: unknown[] = [];
  const select: string[] = [];
  const labels: string[] = [];

  const hasAggregates = Boolean(spec.aggregates?.length);

  if (hasAggregates) {
    // An aggregate query selects exactly its group-by keys and its aggregates.
    // Allowing arbitrary extra columns alongside aggregates would produce a
    // "must appear in GROUP BY" error from Postgres, which the model cannot act
    // on usefully; refusing here with a clear message is cheaper.
    if (spec.columns?.length) {
      throw new Error(
        'Use either "columns" or "aggregates", not both. Columns you want grouped go in "groupBy".',
      );
    }
    for (const g of spec.groupBy ?? []) {
      select.push(`${r.resolve(g)} AS ${q(g.replace('.', '_'))}`);
      labels.push(g.replace('.', '_'));
    }
    for (const a of spec.aggregates!) {
      if (a.op !== 'count' && a.column === '*') {
        throw new Error(`Aggregate "${a.op}" needs a real column; only "count" accepts "*".`);
      }
      select.push(`${a.op.toUpperCase()}(${r.resolveAggregate(a.column)}) AS ${q(a.alias)}`);
      labels.push(a.alias);
    }
  } else {
    const cols = spec.columns?.length
      ? spec.columns
      : catalog.table(spec.table).columns.map(c => c.name);
    for (const c of cols) {
      select.push(`${r.resolve(c)} AS ${q(c.replace('.', '_'))}`);
      labels.push(c.replace('.', '_'));
    }
  }

  let sql = `SELECT ${select.join(', ')}\n  FROM ${q(spec.table)} AS ${q('t0')}`;

  (spec.joins ?? []).forEach((j, i) => {
    const alias = `t${i + 1}`;
    // `left` must name a table already in the query, so a join cannot refer
    // forward to one that has not been added yet.
    const leftRef = r.resolve(j.left);
    const leftAlias = j.left.includes('.') ? j.left.split('.')[0] : 't0';
    const leftIndex = Number(leftAlias.slice(1));
    if (!Number.isInteger(leftIndex) || leftIndex > i) {
      throw new Error(
        `Join ${i + 1} refers to "${leftAlias}", which is not in the query yet. "left" must be a column of an already-added table.`,
      );
    }
    r.aliases.set(alias, j.table);
    if (!catalog.hasColumn(j.table, j.right)) {
      throw new Error(`Unknown column "${j.right}" on joined table "${j.table}".`);
    }
    const kind = (j.kind ?? 'left').toUpperCase();
    sql += `\n  ${kind} JOIN ${q(j.table)} AS ${q(alias)} ON ${leftRef} = ${q(alias)}.${q(j.right)}`;
  });

  if (spec.filters?.length) {
    const clauses = spec.filters.map(f => compileFilter(f, r, params));
    sql += `\n WHERE ${clauses.join('\n   AND ')}`;
  }

  if (hasAggregates && spec.groupBy?.length) {
    sql += `\n GROUP BY ${spec.groupBy.map(g => r.resolve(g)).join(', ')}`;
  }

  if (spec.orderBy?.length) {
    const terms = spec.orderBy.map(o => {
      const dir = (o.direction ?? 'asc').toUpperCase();
      // An alias introduced by an aggregate is orderable by label; anything
      // else must resolve to a real column.
      const isLabel = labels.includes(o.column);
      const ref = isLabel ? q(o.column) : r.resolve(o.column);
      return `${ref} ${dir}`;
    });
    sql += `\n ORDER BY ${terms.join(', ')}`;
  }

  // The limit is always present and always capped. `MAX_ROWS + 1` is requested
  // so the caller can detect truncation without a second COUNT query.
  const limit = Math.min(spec.limit ?? DEFAULT_LIMIT, MAX_ROWS);
  sql += `\n LIMIT $${params.push(limit + 1)}`;
  if (spec.offset) sql += `\n OFFSET $${params.push(spec.offset)}`;

  return { sql, params, labels };
}
