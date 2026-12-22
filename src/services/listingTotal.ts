import pool from '../db/client';

/** `exact` is false when `value` is a planner estimate. */
export type ListingTotal = { value: number; exact: boolean };

export type CountedTable = 'folders' | 'portfolios';

const HIDDEN_TABLE = { folders: 'hidden_folders', portfolios: 'hidden_portfolios' } as const;

/**
 * Total rows of a listing, without ever running `count(*)` over the listed table.
 *
 * Unfiltered: the trigger-maintained counter minus the (few) hidden rows, exact.
 * Filtered: the planner's row estimate for `filter.where`, which must be trusted
 * SQL; user input goes in `filter.params`.
 */
export async function getListingTotal(
  table: CountedTable,
  filter?: { where: string; params: unknown[] }
): Promise<ListingTotal> {
  if (filter) {
    const { rows } = await pool.query<{ 'QUERY PLAN': Array<{ Plan: { 'Plan Rows': number } }> }>(
      `EXPLAIN (FORMAT JSON) SELECT 1 FROM ${table} WHERE ${filter.where}`,
      filter.params
    );
    return { value: rows[0]['QUERY PLAN'][0].Plan['Plan Rows'], exact: false };
  }

  const { rows } = await pool.query<{ total: string }>(
    `SELECT c.value - (SELECT count(*) FROM ${HIDDEN_TABLE[table]} h
                        WHERE EXISTS (SELECT 1 FROM ${table} t WHERE t.owner = h.owner)) AS total
       FROM read_model_counts c WHERE c.table_name = $1`,
    [table]
  );
  return { value: Number(rows[0]?.total ?? 0), exact: true };
}
