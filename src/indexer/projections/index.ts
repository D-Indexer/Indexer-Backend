import type { Queryable } from '../../db/client';
import type { DecodedEvent } from '../events';

export interface ProjectionContext {
  /** Transaction client used for all writes performed by the projection. */
  db: Queryable;
  /** Ledger sequence of the event being applied. */
  ledger: number;
  /** Close time of the ledger the event was included in. */
  closeTime: Date;
  /** Stable identifier of the event in `contract_events`. */
  eventId: string;
}

export interface Projection {
  /** Unique, stable name of the projection (used by `projection_state` and CLI). */
  name: string;
  /** Event topics this projection cares about. */
  topics: readonly DecodedEvent['topic'][];
  /** Apply a single event. Runs inside the page transaction. */
  apply(ctx: ProjectionContext, event: DecodedEvent): Promise<void>;
  /** Drop/reset all derived state owned by this projection. */
  reset(db: Queryable): Promise<void>;
}

export interface ProjectionStateRow {
  name: string;
  last_event_id: string | null;
  status: string;
  updated_at: Date;
}

export interface ProjectionRegistryOptions {
  /** Optional explicit ordering; projections not listed fall back to name order. */
  priority?: readonly string[];
}

export class ProjectionRegistry {
  private readonly projections = new Map<string, Projection>();
  private readonly priority: readonly string[];

  constructor(options: ProjectionRegistryOptions = {}) {
    this.priority = options.priority ?? [];
  }

  register(projection: Projection): this {
    if (this.projections.has(projection.name)) {
      throw new Error(`Projection already registered: ${projection.name}`);
    }
    this.projections.set(projection.name, projection);
    return this;
  }

  registerAll(projections: readonly Projection[]): this {
    for (const projection of projections) this.register(projection);
    return this;
  }

  get(name: string): Projection | undefined {
    return this.projections.get(name);
  }

  has(name: string): boolean {
    return this.projections.has(name);
  }

  /** Projections in deterministic application order. */
  list(): Projection[] {
    const rank = new Map<string, number>();
    this.priority.forEach((name, index) => rank.set(name, index));
    return [...this.projections.values()].sort((a, b) => {
      const ra = rank.get(a.name);
      const rb = rank.get(b.name);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.name.localeCompare(b.name);
    });
  }

  /** Projections interested in a given topic, in deterministic order. */
  forTopic(topic: DecodedEvent['topic']): Projection[] {
    return this.list().filter((projection) => projection.topics.includes(topic));
  }

  /**
   * Apply an event to every projection subscribed to its topic, in
   * deterministic order, and record per-projection state in the same
   * transaction.
   */
  async applyAll(ctx: ProjectionContext, event: DecodedEvent): Promise<void> {
    const matching = this.forTopic(event.topic);
    for (const projection of matching) {
      await projection.apply(ctx, event);
      await recordProjectionState(ctx.db, projection.name, ctx.eventId, 'ok');
    }
  }

  /**
   * Rebuild a single projection from `contract_events` without touching the
   * others. Replays events in `(ledger, id)` order.
   */
  async rebuild(db: Queryable, name: string): Promise<{ name: string; events: number }> {
    const projection = this.projections.get(name);
    if (!projection) {
      throw new Error(`Unknown projection: ${name}`);
    }

    await projection.reset(db);
    await recordProjectionState(db, projection.name, null, 'rebuilding');

    const topics = projection.topics;
    if (topics.length === 0) {
      await recordProjectionState(db, projection.name, null, 'ok');
      return { name, events: 0 };
    }

    const placeholders = topics.map((_, index) => `$${index + 1}`).join(', ');
    const result = await db.query<{
      id: string;
      ledger: number;
      close_time: Date;
      topic: DecodedEvent['topic'];
      payload: unknown;
    }>(
      `SELECT id, ledger, close_time, topic, payload
         FROM contract_events
        WHERE topic IN (${placeholders})
        ORDER BY ledger ASC, id ASC`,
      [...topics],
    );

    let lastEventId: string | null = null;
    for (const row of result.rows) {
      const event = decodeStoredEvent(row);
      const ctx: ProjectionContext = {
        db,
        ledger: row.ledger,
        closeTime: row.close_time,
        eventId: row.id,
      };
      await projection.apply(ctx, event);
      lastEventId = row.id;
    }

    await recordProjectionState(db, projection.name, lastEventId, 'ok');
    return { name, events: result.rows.length };
  }
}

export async function recordProjectionState(
  db: Queryable,
  name: string,
  lastEventId: string | null,
  status: string,
): Promise<void> {
  await db.query(
    `INSERT INTO projection_state (name, last_event_id, status, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (name) DO UPDATE
       SET last_event_id = EXCLUDED.last_event_id,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at`,
    [name, lastEventId, status],
  );
}

function decodeStoredEvent(row: {
  id: string;
  ledger: number;
  close_time: Date;
  topic: DecodedEvent['topic'];
  payload: unknown;
}): DecodedEvent {
  const payload =
    typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
  return {
    ...(payload as Record<string, unknown>),
    id: row.id,
    ledger: row.ledger,
    closeTime: row.close_time,
    topic: row.topic,
  } as DecodedEvent;
}

export { foldersProjection } from './folders';
export { portfoliosProjection } from './portfolios';
export { templatesProjection } from './templates';
export { countersProjection } from './counters';
export { confusablesProjection } from './confusables';
export { digestsProjection } from './digests';
export { outboxProjection } from './outbox';

import { foldersProjection } from './folders';
import { portfoliosProjection } from './portfolios';
import { templatesProjection } from './templates';
import { countersProjection } from './counters';
import { confusablesProjection } from './confusables';
import { digestsProjection } from './digests';
import { outboxProjection } from './outbox';

/** Default registry with all built-in projections registered. */
export function createDefaultProjectionRegistry(): ProjectionRegistry {
  return new ProjectionRegistry({
    priority: [
      'folders',
      'portfolios',
      'templates',
      'counters',
      'confusables',
      'digests',
      'outbox',
    ],
  }).registerAll([
    foldersProjection,
    portfoliosProjection,
    templatesProjection,
    countersProjection,
    confusablesProjection,
    digestsProjection,
    outboxProjection,
  ]);
}