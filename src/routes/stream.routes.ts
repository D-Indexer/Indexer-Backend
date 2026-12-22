import { Router, type Response } from 'express';
import type { IndexedHandler, IndexedSubscription } from '../db/listen';
import { HttpError } from '../http/errors';
import { parseOrBadRequest } from '../http/parse';
import type { EventService } from '../services/event';
import type { Lifecycle } from '../shutdown';
import type { ContractEvent } from '../types';
import { logger } from '../utils/logger';
import { eventCursorSchema } from '../validation/schemas';

const HEARTBEAT_INTERVAL_MS = 15_000;
const PAGE_SIZE = 100;

export interface StreamRoutesDeps {
  events: Pick<EventService, 'listEvents'>;
  /** Notifies of committed indexer pages; `subscribeIndexed` from src/db/listen.ts in production. */
  subscribe: (handler: IndexedHandler) => IndexedSubscription;
  /** Last ledger the indexer has committed; new streams start after it. */
  currentLedger: () => Promise<number>;
  /** Streams never finish by themselves, so they are ended when shutdown starts. */
  lifecycle: Pick<Lifecycle, 'signal'>;
  maxConnectionsPerIp: number;
}

type Cursor = { ledger: number; id: string };

interface StreamClient {
  res: Response;
  topics: Set<string> | null;
  owner: string | undefined;
  /** Last event sent, or the point the stream starts after. */
  cursor: Cursor;
  /** Serialises deliveries, so events are never repeated or reordered. */
  queue: Promise<void>;
}

function queryString(raw: unknown): string | undefined {
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function writeEvent(res: Response, event: ContractEvent): void {
  const { id, ledger, topic, data, ledgerClosedAt } = event;
  res.write(
    `id: ${ledger}:${id}\nevent: ${topic}\ndata: ${JSON.stringify({ id, ledger, topic, data, ledgerClosedAt })}\n\n`
  );
}

/**
 * Server-sent events: one message for each applied contract event, in canonical
 * order. Reconnecting clients resume after `Last-Event-ID`.
 */
export function createStreamRoutes(deps: StreamRoutesDeps): Router {
  const router = Router();
  const clients = new Set<StreamClient>();
  const connectionsByIp = new Map<string, number>();

  /** Send everything after the client's cursor. */
  async function deliver(client: StreamClient): Promise<void> {
    while (clients.has(client)) {
      const { events } = await deps.events.listEvents({
        status: 'applied',
        owner: client.owner,
        cursor: client.cursor,
        limit: PAGE_SIZE,
      });
      for (const event of events) {
        if (!client.topics || client.topics.has(event.topic)) writeEvent(client.res, event);
        client.cursor = { ledger: event.ledger, id: event.id };
      }
      if (events.length < PAGE_SIZE) return;
    }
  }

  function schedule(client: StreamClient): void {
    client.queue = client.queue
      .then(() => deliver(client))
      .catch((err: unknown) => {
        logger.error('Event stream delivery failed', { error: err instanceof Error ? err.message : err });
        // The client reconnects and resumes from its last event id.
        client.res.end();
      });
  }

  let subscription: IndexedSubscription | null = null;
  function ensureSubscribed(): void {
    subscription ??= deps.subscribe(() => {
      for (const client of clients) schedule(client);
    });
  }

  deps.lifecycle.signal.addEventListener(
    'abort',
    () => {
      for (const { res } of clients) res.end();
      void subscription?.stop();
    },
    { once: true }
  );

  router.get('/stream', async (req, res) => {
    const ip = req.ip ?? 'unknown';
    const open = connectionsByIp.get(ip) ?? 0;
    if (open >= deps.maxConnectionsPerIp) throw new HttpError(429, 'Too many stream connections');

    const resumeFrom = queryString(req.header('last-event-id')) ?? queryString(req.query['lastEventId']);
    const topics = queryString(req.query['topics']);
    const client: StreamClient = {
      res,
      topics: topics === undefined ? null : new Set(topics.split(',').map((topic) => topic.trim())),
      owner: queryString(req.query['owner']),
      cursor: resumeFrom
        ? parseOrBadRequest(eventCursorSchema, resumeFrom)
        : { ledger: (await deps.currentLedger()) + 1, id: '' },
      queue: Promise.resolve(),
    };

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.write(': connected\n\n');

    const heartbeat = setInterval(() => res.write(`: heartbeat ${Date.now()}\n\n`), HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    clients.add(client);
    connectionsByIp.set(ip, open + 1);
    res.once('close', () => {
      clearInterval(heartbeat);
      clients.delete(client);
      const left = (connectionsByIp.get(ip) ?? 1) - 1;
      if (left > 0) connectionsByIp.set(ip, left);
      else connectionsByIp.delete(ip);
    });

    ensureSubscribed();
    schedule(client);
  });

  return router;
}
