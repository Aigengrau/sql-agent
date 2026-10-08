/**
 * The query specification the model is allowed to emit.
 *
 * This type is the security boundary of the whole project. The model never
 * writes SQL; it fills in this shape, and `compile.ts` turns it into a single
 * parameterised statement after checking every identifier against the catalog.
 *
 * Everything here is deliberately closed: a fixed operator set, a fixed
 * aggregate set, join directions limited to left/inner. Anything the model
 * invents that is not in these unions fails validation before it reaches the
 * database, which means an unexpected value is a rejected request rather than
 * an interesting SQL fragment.
 */
import { z } from 'zod';

export const COMPARISON_OPS = [
  'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'is_null', 'not_null',
] as const;
export type ComparisonOp = (typeof COMPARISON_OPS)[number];

export const AGGREGATE_OPS = ['count', 'sum', 'avg', 'min', 'max'] as const;
export type AggregateOp = (typeof AGGREGATE_OPS)[number];

/** Hard ceiling on rows per call, regardless of what the model asks for. */
export const MAX_ROWS = 200;
/** A query may touch the base table plus this many joined tables. */
export const MAX_JOINS = 3;

const identifier = z.string().min(1).max(63);

/**
 * `left` names a column on a table already in the query; `right` names a column
 * on the table being added. Keeping the direction explicit means the compiler
 * never has to guess which side of the join an ambiguous column belongs to.
 */
export const joinSchema = z.object({
  table: identifier,
  left: identifier,
  right: identifier,
  kind: z.enum(['left', 'inner']).optional(),
});

/**
 * Values arrive as strings even when they are numbers or dates. The model is
 * unreliable about JSON types — it will send "5", 5 and 5.0 for the same
 * intent — and the driver casts the parameter against the real column type
 * anyway. One string path is less code and fewer edge cases than a union.
 */
export const filterSchema = z.object({
  column: identifier,
  op: z.enum(COMPARISON_OPS),
  value: z.string().optional(),
  values: z.array(z.string()).max(100).optional(),
});

export const aggregateSchema = z.object({
  op: z.enum(AGGREGATE_OPS),
  column: z.string().min(1).max(63),
  alias: identifier,
});

export const querySpecSchema = z.object({
  table: identifier,
  columns: z.array(identifier).max(40).optional(),
  joins: z.array(joinSchema).max(MAX_JOINS).optional(),
  filters: z.array(filterSchema).max(20).optional(),
  groupBy: z.array(identifier).max(10).optional(),
  aggregates: z.array(aggregateSchema).max(10).optional(),
  orderBy: z.array(z.object({
    column: identifier,
    direction: z.enum(['asc', 'desc']).optional(),
  })).max(5).optional(),
  limit: z.number().int().min(1).max(MAX_ROWS).optional(),
  offset: z.number().int().min(0).optional(),
});

export type QuerySpec = z.infer<typeof querySpecSchema>;
export type Join = z.infer<typeof joinSchema>;
export type Filter = z.infer<typeof filterSchema>;
export type Aggregate = z.infer<typeof aggregateSchema>;
