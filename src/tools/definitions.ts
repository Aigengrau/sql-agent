/**
 * Tool definitions.
 *
 * The descriptions are part of the engineering, not documentation. Most of the
 * agent's failure modes are fixed here rather than in code:
 *
 *   · "Call describe_data_source before reading" stops invented column names.
 *   · The t0/t1 alias convention stops ambiguous joins.
 *   · "Do not sum across currencies" stops a class of wrong answer that looks
 *     perfectly plausible in the output.
 *
 * Every tool carries `strict: true`, so arguments are schema-valid before they
 * reach the executor and the Zod parse there is a second line rather than the
 * only one.
 */
import { MAX_ROWS, COMPARISON_OPS, AGGREGATE_OPS } from '../query/spec.js';

const str = { type: 'string' as const };
const int = { type: 'integer' as const };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object' as const,
  properties,
  required,
  additionalProperties: false,
});

const readDataParams = obj({
  table: { ...str, description: 'Base table, addressed as t0.' },
  columns: {
    type: 'array', items: str,
    description: 'Columns to return, as "column" (t0) or "t2.column". Omit for every column of t0. Cannot be combined with aggregates.',
  },
  joins: {
    type: 'array',
    items: obj({
      table: str,
      left: { ...str, description: 'Column on a table ALREADY in the query, e.g. "t0.customer_id".' },
      right: { ...str, description: 'Column on the table being added, e.g. "id".' },
      kind: { type: 'string', enum: ['left', 'inner'] },
    }, ['table', 'left', 'right']),
    description: 'Joined tables become t1, t2, t3 in the order given. Maximum 3.',
  },
  filters: {
    type: 'array',
    items: obj({
      column: str,
      op: { type: 'string', enum: [...COMPARISON_OPS] },
      value: { ...str, description: 'Single value, always as a string — numbers and dates too.' },
      values: { type: 'array', items: str, description: 'Value list; required for op "in".' },
    }, ['column', 'op']),
  },
  groupBy: { type: 'array', items: str, description: 'Grouping keys. Use with aggregates.' },
  aggregates: {
    type: 'array',
    items: obj({
      op: { type: 'string', enum: [...AGGREGATE_OPS] },
      column: { ...str, description: 'Column to aggregate. Only "count" accepts "*".' },
      alias: { ...str, description: 'Output column name.' },
    }, ['op', 'column', 'alias']),
    description: 'Prefer aggregates over reading rows and adding them up yourself.',
  },
  orderBy: {
    type: 'array',
    items: obj({ column: str, direction: { type: 'string', enum: ['asc', 'desc'] } }, ['column']),
  },
  limit: { ...int, description: `Rows to return, maximum ${MAX_ROWS}.` },
  offset: int,
}, ['table']);

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: ReturnType<typeof obj>;
  strict: true;
}

const tool = (name: string, description: string, input_schema: ReturnType<typeof obj>): ToolDefinition =>
  ({ name, description, input_schema, strict: true });

export const DATA_TOOLS: ToolDefinition[] = [
  tool(
    'list_data_sources',
    'List the business tables you are allowed to read, with a description of what each one holds. ' +
    'Search by table name or by words in the description; an empty search returns everything. ' +
    'Start here — the set of readable tables is fixed and does not include everything in the database.',
    obj({ search: str, offset: int }),
  ),
  tool(
    'describe_data_source',
    'Columns, types and foreign keys for one table. Call this before read_data on a table you have not ' +
    'yet described. Do not guess column names — a wrong name is a failed round, and the foreign keys ' +
    'tell you exactly how to join.',
    obj({ table: str }, ['table']),
  ),
  tool(
    'read_data',
    'Read rows, or compute an exact summary. READ ONLY — this cannot modify anything. ' +
    'The base table is t0 and joined tables are t1/t2/t3 in the order you list them; reference columns ' +
    'as "t0.column" or bare for t0. Prefer aggregates over fetching rows and adding them up yourself: ' +
    'it is cheaper and it does not silently truncate. Never sum amounts across different currencies — ' +
    'group by currency instead. If the result reports hasMore, say so rather than presenting a partial ' +
    'answer as complete.',
    readDataParams,
  ),
];

export const FILE_TOOLS: ToolDefinition[] = [
  tool(
    'prepare_data_file',
    'Produce a downloadable CSV from a query, with the same parameters as read_data. The file contains ' +
    'only the rows the query returned — not the whole table. If the result is partial you must say so in ' +
    'your answer. Do not invent a download URL; the server attaches the file.',
    readDataParams,
  ),
];

export const ALL_TOOLS = [...DATA_TOOLS, ...FILE_TOOLS];
