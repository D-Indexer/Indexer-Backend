import { EventSource, GetEventsParams, GetEventsResult, LedgerRangeError } from './rpc';
import { logger } from '../utils/logger';

/** Max requests spent looking for the first event after the last stored one. */
const MAX_PROBE_PAGES = 10;

/** Thrown when the RPC keeps skipping events that follow the last stored one. */
export class CursorDiscontinuityError extends Error {
  constructor(
    readonly lastEventId: string,
    readonly missingEventId: string,
    readonly firstEventId: string
  ) {
    super(
      `getEvents skipped event ${missingEventId}: the last stored event is ${lastEventId}, but the page ` +
        `starts at ${firstEventId}. The cursor was not advanced; see docs/operations.md#cursor-discontinuity.`
    );
    this.name = 'CursorDiscontinuityError';
  }
}

const EVENT_ID_RE = /^(\d+)-(\d+)$/;

/** Total order over RPC event ids (`<TOID>-<event index>`): negative when `a` comes first. */
export function compareEventIds(a: string, b: string): number {
  const left = EVENT_ID_RE.exec(a);
  const right = EVENT_ID_RE.exec(b);
  if (!left || !right) throw new Error(`Invalid event id: ${left ? b : a}`);
  for (const part of [1, 2]) {
    const diff = BigInt(left[part]) - BigInt(right[part]);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  return 0;
}

export function eventLedger(id: string): number {
  return Number(BigInt(id.split('-')[0]) >> 32n);
}

function firstEventAfter(page: GetEventsResult, lastEventId: string): string | null {
  return page.events.find((event) => compareEventIds(event.id, lastEventId) > 0)?.id ?? null;
}

/**
 * Re-read from the ledger of the last stored event, without its paging cursor,
 * and return the first event that `page` skipped (null when there is none).
 */
async function findSkippedEvent(
  rpc: EventSource,
  params: GetEventsParams,
  page: GetEventsResult,
  lastEventId: string
): Promise<string | null> {
  const first = firstEventAfter(page, lastEventId);
  if (!first) return null;

  const filter = params.contractIds ? { contractIds: params.contractIds } : { contractId: params.contractId };
  const startLedger = Math.max(eventLedger(lastEventId), page.oldestLedger);
  let request: GetEventsParams = { ...filter, limit: params.limit, startLedger };
  for (let i = 0; i < MAX_PROBE_PAGES; i++) {
    let probe: GetEventsResult;
    try {
      probe = await rpc.getEvents(request);
    } catch (err) {
      if (!(err instanceof LedgerRangeError)) throw err;
      logger.warn('Cannot verify cursor continuity: ledger outside the RPC range', { startLedger });
      return null;
    }
    const next = firstEventAfter(probe, lastEventId);
    if (next) return compareEventIds(next, first) < 0 ? next : null;
    if (probe.events.length < params.limit) return null;
    request = { ...filter, limit: params.limit, cursor: probe.cursor };
  }
  logger.warn('Cannot verify cursor continuity: too many events in one ledger', { startLedger });
  return null;
}

/**
 * Check that `page` resumes right after `lastEventId`. When it skips an event,
 * re-fetch it once from the same RPC, then once from an alternate RPC if there
 * is one. Returns the first continuous page, or throws CursorDiscontinuityError.
 */
export async function ensureContinuity(
  rpc: EventSource,
  params: GetEventsParams,
  page: GetEventsResult,
  lastEventId: string | undefined,
  onGap: () => Promise<void>
): Promise<GetEventsResult> {
  if (!lastEventId || page.events.length === 0) return page;

  if (compareEventIds(page.events[0].id, lastEventId) <= 0) {
    // Harmless: events are deduplicated by id.
    logger.warn('getEvents page overlaps the previous one', { lastEventId, firstEventId: page.events[0].id });
  }

  const missing = await findSkippedEvent(rpc, params, page, lastEventId);
  if (!missing) return page;

  logger.warn('getEvents skipped events; re-fetching the page', { lastEventId, missingEventId: missing });
  await onGap();

  const alternate = rpc.getEventsFromAlternate?.bind(rpc);
  const sources = [() => rpc.getEvents(params), ...(alternate ? [() => alternate(params)] : [])];
  for (const fetch of sources) {
    try {
      const retried = await fetch();
      if (!retried) continue;
      // The skipped event is known to exist, so the page must now start at or before it.
      const first = firstEventAfter(retried, lastEventId);
      if (first && compareEventIds(first, missing) <= 0) return retried;
    } catch (err) {
      logger.warn('Re-fetch after a cursor discontinuity failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  throw new CursorDiscontinuityError(lastEventId, missing, firstEventAfter(page, lastEventId) ?? '');
}
