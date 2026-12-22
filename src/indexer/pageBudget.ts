import type { Pool } from 'pg';
import { logger } from '../utils/logger';
import { ResponseTooLargeError, type EventSource, type RawEvent } from './rpc';

export const DEFAULT_MAX_PAGE_BYTES = 16 * 1024 * 1024;

/** `indexer_state` key holding the reduced page limit while one is in effect. */
export const PAGE_LIMIT_STATE_KEY = 'effective_page_limit';

let effectivePageLimit: number | null = null;

/** Page limit currently in effect, or null before the first request. */
export function getEffectivePageLimit(): number | null {
  return effectivePageLimit;
}

/** Approximate size of an event: its XDR strings dominate and are ASCII. */
export function eventBytes(event: RawEvent): number {
  return event.value.length + event.topic.reduce((sum, topic) => sum + topic.length, 0);
}

/**
 * Yield events in sub-batches of about `maxBytes`. When the page is over budget,
 * the payloads of each sub-batch are released once the consumer is done with it.
 */
export function* splitByBytes(events: RawEvent[], maxBytes: number): Generator<RawEvent[]> {
  let start = 0;
  let bytes = 0;
  for (const [i, event] of events.entries()) {
    const size = eventBytes(event);
    if (i > start && bytes + size > maxBytes) {
      const batch = events.slice(start, i);
      yield batch;
      for (const [j, done] of batch.entries()) events[start + j] = { ...done, topic: [], value: '' };
      start = i;
      bytes = 0;
    }
    bytes += size;
  }
  if (start < events.length) yield events.slice(start);
}

/**
 * Wrap an RPC source so an oversized `getEvents` response halves the requested
 * limit. The reduced limit is persisted, so a restart does not retry the page
 * that ran out of memory, and doubles back after each page that fits. A single
 * event over the budget is fetched uncapped, otherwise the cursor could never
 * move past it.
 */
export function withAdaptivePageLimit(
  rpc: EventSource,
  db: Pick<Pool, 'query'>,
  maxBytes: number
): EventSource {
  let limit: number | null = null;

  const persist = async (value: number | null) => {
    if (value === null) {
      await db.query('DELETE FROM indexer_state WHERE key = $1', [PAGE_LIMIT_STATE_KEY]);
      return;
    }
    const updated = await db.query('UPDATE indexer_state SET value = $2, updated_at = NOW() WHERE key = $1', [
      PAGE_LIMIT_STATE_KEY,
      String(value),
    ]);
    if (!updated.rowCount) {
      await db.query('INSERT INTO indexer_state (key, value) VALUES ($1, $2)', [
        PAGE_LIMIT_STATE_KEY,
        String(value),
      ]);
    }
  };

  const getEvents: EventSource['getEvents'] = async (params, ...rest) => {
    if (limit === null) {
      const { rows } = await db.query<{ value: string }>('SELECT value FROM indexer_state WHERE key = $1', [
        PAGE_LIMIT_STATE_KEY,
      ]);
      limit = Number(rows[0]?.value) || params.limit;
    }
    for (;;) {
      const current = Math.min(limit, params.limit);
      effectivePageLimit = current;
      try {
        const page = await rpc.getEvents(
          { ...params, limit: current, ...(current > 1 ? { maxBytes } : {}) },
          ...rest
        );
        if (current < params.limit) {
          limit = Math.min(params.limit, current * 2);
          await persist(limit < params.limit ? limit : null);
        }
        return page;
      } catch (err) {
        if (!(err instanceof ResponseTooLargeError) || current <= 1) throw err;
        limit = Math.floor(current / 2);
        await persist(limit);
        logger.warn('RPC page exceeded INDEXER_MAX_PAGE_BYTES; reducing the page limit', { maxBytes, limit });
      }
    }
  };

  return new Proxy(rpc, {
    get: (target, key, receiver) => (key === 'getEvents' ? getEvents : Reflect.get(target, key, receiver)),
  });
}
