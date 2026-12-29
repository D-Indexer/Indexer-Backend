import type { Request, RequestHandler } from 'express';
import type { Pool } from 'pg';
import { badRequest, tooEarly } from '../http/errors';
import { readState, STATE } from '../indexer/stellar';
import { minLedgerSchema } from '../validation/schemas';

/** `indexer_state.last_ledger` is cached for at most this long. */
const LEDGER_CACHE_TTL_MS = 1000;
/** Poll interval while waiting for the indexer to reach `minLedger`. */
const WAIT_POLL_MS = 100;

export interface ReadConsistencyOptions {
  db: Pick<Pool, 'query'>;
  /** How long to wait for the indexer to reach `minLedger` before answering 425. */
  waitMs: number;
}

function requestedMinLedger(req: Request): number | null {
  const fromQuery = req.query['minLedger'];
  const raw = typeof fromQuery === 'string' ? fromQuery : req.header('x-min-ledger');
  if (raw === undefined || raw.trim() === '') return null;

  const parsed = minLedgerSchema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.errors[0]?.message ?? 'Invalid minLedger');
  return parsed.data;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read-your-writes guard for read endpoints: sets `X-Indexed-Ledger` on every
 * response and, when the client asks for `minLedger`, waits up to `waitMs` for
 * the indexer to reach it before answering 425.
 */
export function createReadConsistency({ db, waitMs }: ReadConsistencyOptions): RequestHandler {
  let cached: { value: number | null; at: number } | null = null;

  /** Highest ledger the indexer has applied, or `null` when it has not started. */
  async function indexedLedger(fresh = false): Promise<number | null> {
    if (!fresh && cached && Date.now() - cached.at < LEDGER_CACHE_TTL_MS) return cached.value;
    const raw = (await readState(db))[STATE.lastLedger];
    const parsed = raw === undefined ? NaN : Number(raw);
    const value = Number.isSafeInteger(parsed) ? parsed : null;
    cached = { value, at: Date.now() };
    return value;
  }

  return async (req, res, next) => {
    const minLedger = requestedMinLedger(req);
    let indexed = await indexedLedger();

    if (minLedger !== null) {
      const deadline = Date.now() + waitMs;
      while ((indexed === null || indexed < minLedger) && Date.now() < deadline) {
        await sleep(Math.min(WAIT_POLL_MS, Math.max(0, deadline - Date.now())));
        indexed = await indexedLedger(true);
      }
    }

    if (indexed !== null) res.setHeader('X-Indexed-Ledger', String(indexed));
    if (minLedger !== null && (indexed === null || indexed < minLedger)) {
      throw tooEarly(`Indexer has not reached ledger ${minLedger} yet (currently at ${indexed ?? 'none'})`, {
        'Retry-After': '1',
      });
    }
    next();
  };
}
