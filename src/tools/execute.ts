/**
 * Tool dispatch.
 *
 * Results are deliberately shaped for a model rather than for a UI:
 *
 *   · `hasMore` / `nextOffset` so it can page instead of assuming completeness.
 *   · `readAt` so "as of when" is answerable without a second question.
 *   · `sources` accumulated across the turn, so the final answer can cite
 *     which tables it actually came from.
 *
 * A tool failure returns a *result* describing the error rather than throwing
 * out of the loop. The model can usually fix its own mistake — a wrong column
 * name, a missing join — on the next round, and ending the turn on a
 * recoverable error wastes the rounds already paid for.
 */
import type { Pool } from 'pg';
import { Catalog } from '../catalog.js';
import { compile } from '../query/compile.js';
import { querySpecSchema, MAX_ROWS } from '../query/spec.js';
import { toCsv, type CsvFile } from '../export/csv.js';

export interface ToolContext {
  pool: Pool;
  catalog: Catalog;
  /** Tables actually read this turn, for citation. */
  sources: Set<string>;
  files: CsvFile[];
  maxFiles: number;
}

export interface ToolOutcome {
  result: unknown;
  isError: boolean;
}

/** Caps a single cell so one enormous text field cannot dominate the context. */
const MAX_CELL_CHARS = 500;

function truncateCells(rows: Record<string, unknown>[]): { rows: Record<string, unknown>[]; truncated: boolean } {
  let truncated = false;
  const out = rows.map(row => {
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string' && v.length > MAX_CELL_CHARS) {
        copy[k] = v.slice(0, MAX_CELL_CHARS) + '…';
        truncated = true;
      } else copy[k] = v;
    }
    return copy;
  });
  return { rows: out, truncated };
}

async function runQuery(args: unknown, ctx: ToolContext) {
  const spec = querySpecSchema.parse(args);
  const { sql, params, labels } = compile(spec, ctx.catalog);

  const { rows } = await ctx.pool.query(sql, params);

  // compile() asked for limit+1 so truncation is detectable without a COUNT.
  const limit = Math.min(spec.limit ?? 50, MAX_ROWS);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  ctx.sources.add(spec.table);
  for (const j of spec.joins ?? []) ctx.sources.add(j.table);

  const { rows: safeRows, truncated } = truncateCells(page as Record<string, unknown>[]);

  return {
    spec, labels,
    payload: {
      rows: safeRows,
      rowCount: safeRows.length,
      hasMore,
      nextOffset: hasMore ? (spec.offset ?? 0) + limit : undefined,
      valuesTruncated: truncated,
      readAt: new Date().toISOString(),
      sources: [...ctx.sources],
    },
  };
}

export async function executeTool(name: string, args: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  try {
    switch (name) {
      case 'list_data_sources': {
        const { search, offset } = (args ?? {}) as { search?: string; offset?: number };
        const found = ctx.catalog.search(search ?? '', offset ?? 0);
        return {
          isError: false,
          result: {
            tables: found.tables.map(t => ({ table: t.name, description: t.description })),
            total: found.total,
            hasMore: found.hasMore,
            nextOffset: found.hasMore ? (offset ?? 0) + found.tables.length : undefined,
          },
        };
      }

      case 'describe_data_source': {
        const { table } = (args ?? {}) as { table?: string };
        if (!table) throw new Error('describe_data_source requires "table".');
        const info = ctx.catalog.table(table);
        return {
          isError: false,
          result: {
            table: info.name,
            description: info.description,
            columns: info.columns.map(c => ({ name: c.name, type: c.dataType, nullable: c.nullable })),
            foreignKeys: info.foreignKeys.map(f => ({
              column: f.column, references: `${f.referencesTable}.${f.referencesColumn}`,
            })),
          },
        };
      }

      case 'read_data': {
        const { payload } = await runQuery(args, ctx);
        return { isError: false, result: payload };
      }

      case 'prepare_data_file': {
        if (ctx.files.length >= ctx.maxFiles) {
          throw new Error(`At most ${ctx.maxFiles} files per answer.`);
        }
        const { payload, labels } = await runQuery(args, ctx);
        const file = toCsv(payload.rows, {
          labels,
          partial: payload.hasMore || payload.valuesTruncated,
          name: `export-${ctx.files.length + 1}.csv`,
        });
        ctx.files.push(file);
        return {
          isError: false,
          result: {
            file: file.name,
            rowCount: file.rowCount,
            partial: file.partial,
            note: file.partial
              ? 'The file contains only part of the matching data — tell the user it is partial.'
              : 'The file contains every row the query returned.',
            readAt: payload.readAt,
          },
        };
      }

      default:
        return { isError: true, result: { error: `No such tool "${name}".` } };
    }
  } catch (err) {
    // Shaped as a result, not thrown: the model can correct a bad column name
    // on the next round, and the message is written to tell it how.
    return {
      isError: true,
      result: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}
