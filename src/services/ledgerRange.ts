import type { Pool } from 'pg';
import { badRequest } from '../http/errors';

/** Rejects a point-in-time read (`?atLedger=`) outside the ledgers indexed so far. */
export async function assertIndexedLedger(db: Pick<Pool, 'query'>, ledger: number): Promise<void> {
  const { rows } = await db.query<{ earliest: number | null; latest: number | null }>(
    `SELECT (SELECT MIN(ledger) FROM contract_events) AS earliest,
            GREATEST(
              (SELECT MAX(ledger) FROM contract_events),
              (SELECT MAX(value::int) FROM indexer_state WHERE key = 'last_ledger')
            ) AS latest`
  );
  const earliest = rows[0]?.earliest ?? null;
  const latest = rows[0]?.latest ?? null;
  if (earliest === null || ledger < earliest) {
    throw badRequest('atLedger is before the earliest indexed ledger');
  }
  if (latest === null || ledger > latest) {
    throw badRequest('atLedger is after the last indexed ledger');
  }
}
