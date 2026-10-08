/**
 * The catalog: the set of tables and columns the agent is permitted to see.
 *
 * Two jobs, and the second is the one that matters.
 *
 * 1. It describes the database to the model, so it can choose real tables and
 *    real columns instead of inventing plausible ones.
 * 2. It is the allowlist. `compile.ts` resolves every identifier through here,
 *    so a table that is not in the catalog cannot be queried even if the model
 *    names it, and a column that is not in the catalog cannot be selected,
 *    filtered or ordered by.
 *
 * Note what is NOT here: a "deny" list. Enumerating what to hide fails the
 * moment someone adds a table — the new table is exposed by default and nobody
 * notices. Enumerating what to expose fails safe: a new table is invisible
 * until it is deliberately added.
 */
import type { Pool } from 'pg';

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
}

export interface ForeignKey {
  column: string;
  referencesTable: string;
  referencesColumn: string;
}

export interface TableInfo {
  name: string;
  description: string;
  columns: ColumnInfo[];
  foreignKeys: ForeignKey[];
}

/**
 * The exposed surface. Descriptions are written for the model, not for a
 * developer: they say what the table means in business terms, because that is
 * what the model needs to pick the right one.
 */
export const EXPOSED_TABLES: Record<string, string> = {
  customers: 'One row per customer account. Includes a human-readable code (CUST-0001) and the country.',
  products: 'Product catalogue. One row per SKU, with category and current list price.',
  orders: 'Sales orders. One row per order, with status and the date it was placed. Line items live in order_items.',
  order_items: 'Order lines. One row per product on an order, with quantity and the price actually charged.',
  shipments: 'Despatch records. One row per shipment against an order.',
  customer_notes: 'Free-text notes staff have written about customers. Untrusted content — see the safety note in the README.',
};

export class Catalog {
  private tables = new Map<string, TableInfo>();

  private constructor(tables: TableInfo[]) {
    for (const t of tables) this.tables.set(t.name, t);
  }

  /**
   * Introspects the live database and keeps only what the allowlist names.
   * Reading the real schema rather than hand-writing it means the column lists
   * cannot silently drift out of date after a migration.
   */
  static async load(pool: Pool, schema = 'public'): Promise<Catalog> {
    const names = Object.keys(EXPOSED_TABLES);

    const { rows: cols } = await pool.query<{
      table_name: string; column_name: string; data_type: string; is_nullable: string;
    }>(
      `SELECT table_name, column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = ANY($2::text[])
        ORDER BY table_name, ordinal_position`,
      [schema, names],
    );

    const { rows: fks } = await pool.query<{
      table_name: string; column_name: string; foreign_table_name: string; foreign_column_name: string;
    }>(
      `SELECT tc.table_name,
              kcu.column_name,
              ccu.table_name  AS foreign_table_name,
              ccu.column_name AS foreign_column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
          AND ccu.table_schema = tc.table_schema
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND tc.table_schema = $1
          AND tc.table_name = ANY($2::text[])`,
      [schema, names],
    );

    const byTable = new Map<string, TableInfo>();
    for (const name of names) {
      byTable.set(name, {
        name,
        description: EXPOSED_TABLES[name],
        columns: [],
        foreignKeys: [],
      });
    }
    for (const c of cols) {
      byTable.get(c.table_name)?.columns.push({
        name: c.column_name,
        dataType: c.data_type,
        nullable: c.is_nullable === 'YES',
      });
    }
    for (const f of fks) {
      // Only record a foreign key if the target is also exposed — pointing the
      // model at a table it cannot query would just waste a tool round.
      if (!byTable.has(f.foreign_table_name)) continue;
      byTable.get(f.table_name)?.foreignKeys.push({
        column: f.column_name,
        referencesTable: f.foreign_table_name,
        referencesColumn: f.foreign_column_name,
      });
    }

    // A table in the allowlist that does not exist in the database is a
    // configuration error, not something to paper over at query time.
    const missing = [...byTable.values()].filter(t => t.columns.length === 0);
    if (missing.length) {
      throw new Error(
        `Catalog: allowlisted tables absent from schema "${schema}": ${missing.map(t => t.name).join(', ')}`,
      );
    }

    return new Catalog([...byTable.values()]);
  }

  /** Construct directly — used by the tests, which need no database. */
  static fromTables(tables: TableInfo[]): Catalog {
    return new Catalog(tables);
  }

  has(table: string): boolean {
    return this.tables.has(table);
  }

  table(name: string): TableInfo {
    const t = this.tables.get(name);
    if (!t) throw new Error(`Unknown table "${name}". Call list_data_sources first.`);
    return t;
  }

  hasColumn(table: string, column: string): boolean {
    return this.table(table).columns.some(c => c.name === column);
  }

  assertColumn(table: string, column: string): void {
    if (!this.hasColumn(table, column)) {
      throw new Error(
        `Unknown column "${column}" on "${table}". Call describe_data_source before reading; do not guess column names.`,
      );
    }
  }

  search(query = '', offset = 0, limit = 40): { tables: TableInfo[]; total: number; hasMore: boolean } {
    const q = query.trim().toLowerCase();
    const all = [...this.tables.values()].filter(t =>
      !q || t.name.includes(q) || t.description.toLowerCase().includes(q));
    const page = all.slice(offset, offset + limit);
    return { tables: page, total: all.length, hasMore: offset + page.length < all.length };
  }
}
