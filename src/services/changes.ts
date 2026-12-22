import type { Pool } from 'pg';

/**
 * Entity-level change feed for read-model synchronisation.
 *
 * The feed is derived from applied contract events (`contract_events`) in
 * canonical order (ledger, id). Each event is mapped to one or more
 * entity-level upserts/deletes for folders, portfolios and templates.
 *
 * Cursors are opaque and stable: they are the base64url encoding of the last
 * consumed event id. A cursor that is malformed, or that points to an event
 * that is no longer stored, results in a `CursorExpiredError` so the caller
 * can respond with `410 Gone` and instruct a full resync.
 */

export type ChangeEntity = 'folder' | 'portfolio' | 'template';
export type ChangeOp = 'upsert' | 'delete';

export interface EntityChange {
  entity: ChangeEntity;
  /** Folder or portfolio owner, or template id. */
  key: string;
  op: ChangeOp;
  /** Decoded event data; null for deletes. */
  data: Record<string, unknown> | null;
  cursor: string;
}

export interface GetChangesOptions {
  since?: string | undefined;
  limit?: number;
}

export interface GetChangesResult {
  changes: EntityChange[];
  nextCursor: string | null;
}

export class CursorExpiredError extends Error {
  constructor(message = 'Cursor expired or invalid; resync from the beginning') {
    super(message);
    this.name = 'CursorExpiredError';
  }
}

type AppliedEventRow = { id: string; topic: string; data: Record<string, unknown> | null };

function mapEventToChanges({ id, topic, data }: AppliedEventRow): EntityChange[] {
  if (data === null) return [];
  const cursor = Buffer.from(id).toString('base64url');
  const change = (entity: ChangeEntity, field: string, op: ChangeOp = 'upsert'): EntityChange => ({
    entity,
    key: String(data[field]),
    op,
    data: op === 'delete' ? null : data,
    cursor,
  });

  switch (topic) {
    case 'folder_cl':
    case 'tmpl_set':
      return [change('folder', 'owner')];
    case 'tmpl_reg':
      return [change('template', 'templateId')];
    case 'port_mint':
    case 'port_upd':
      return [change('portfolio', 'owner')];
    case 'port_xfer':
      return [change('portfolio', 'from', 'delete'), change('portfolio', 'to')];
    default:
      return [];
  }
}

/**
 * Fetch a page of entity-level changes in canonical event order.
 *
 * @throws CursorExpiredError when `since` is malformed or references an event
 *   that is no longer stored.
 */
export async function getChanges(
  db: Pick<Pool, 'query'>,
  { since, limit = 100 }: GetChangesOptions = {}
): Promise<GetChangesResult> {
  let after = { ledger: 0, id: '' };
  if (since !== undefined) {
    const id = Buffer.from(since, 'base64url').toString('utf8');
    const { rows } = await db.query<{ ledger: number; id: string }>(
      'SELECT ledger, id FROM contract_events WHERE id = $1',
      [id]
    );
    if (!rows[0]) throw new CursorExpiredError();
    after = rows[0];
  }

  // One extra row tells whether another page exists.
  const { rows } = await db.query<AppliedEventRow>(
    `SELECT id, topic, data FROM contract_events
      WHERE status = 'applied' AND (ledger, id) > ($1, $2)
      ORDER BY ledger, id
      LIMIT $3`,
    [after.ledger, after.id, limit + 1]
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  return {
    changes: page.flatMap(mapEventToChanges),
    nextCursor: rows.length > limit && last ? Buffer.from(last.id).toString('base64url') : null,
  };
}
