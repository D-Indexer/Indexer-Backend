import type { Pool } from 'pg';
import type { RequestHandler } from 'express';
import { decodeCursor, encodeCursor, type CursorOrder } from '../http/cursor';
import { addressLookupSchema, normaliseCid } from '../validation/schemas';
import { badRequest } from '../http/errors';

export type Dependencies = { db: Pool };
type Collection = 'folders' | 'portfolios';

export function limitOf(limit: unknown): number {
  if (limit === undefined) return 20;
  if (typeof limit !== 'string' || !/^(?:[1-9][0-9]?|100)$/.test(limit)) throw badRequest('Invalid limit');
  return Number(limit);
}

export function item(row: Record<string, unknown>) {
  const base = {
    owner: row.owner,
    templateId: row.template_id === null ? null : Number(row.template_id),
    updatedAt: row.updated_at,
  };
  if ('claimed_at' in row) return { ...base, name: row.name, claimedAt: row.claimed_at };
  const raw = row.ipfs_cid_raw ?? row.ipfs_cid;
  const cid = row.cid_normalized ?? (typeof raw === 'string' ? normaliseCid(raw) : null);
  return {
    ...base,
    ipfsCid: cid,
    ipfsCidRaw: raw,
    cidValid: !!cid,
    mintedAt: row.minted_at,
    archival: { liveUntilLedger: row.live_until_ledger ?? null, archived: row.archived ?? false },
  };
}

export function list(db: Pool, table: Collection): RequestHandler {
  return async (req, res) => {
    const order = req.query.order ?? (table === 'folders' ? 'claimed_at' : 'minted_at');
    if (table === 'folders' ? order !== 'claimed_at' : order !== 'minted_at' && order !== 'updated_at') {
      throw badRequest('Invalid order');
    }
    const sort = order as CursorOrder;
    const limit = limitOf(req.query.limit);
    const raw = req.query.cursor;
    if (raw !== undefined && typeof raw !== 'string') throw badRequest('Invalid cursor');
    const cursor = raw === undefined ? null : decodeCursor(raw, sort);
    const { rows } = await db.query(
      `SELECT t.* FROM ${table} t
      WHERE NOT EXISTS (SELECT 1 FROM hidden_${table} h WHERE h.owner=t.owner)
        AND ($1::timestamptz IS NULL OR (t.${sort},t.owner)>($1::timestamptz,$2::text))
      ORDER BY t.${sort},t.owner LIMIT $3`,
      [cursor?.at, cursor?.owner, limit + 1]
    );
    const last = rows[limit - 1];
    const nextCursor =
      rows.length > limit
        ? encodeCursor({ order: sort, at: last[sort].toISOString(), owner: last.owner })
        : null;
    res.json({ items: rows.slice(0, limit).map(item), nextCursor });
  };
}

export function lookup(db: Pool, table: Collection): RequestHandler {
  return async (req, res) => {
    const parsed = addressLookupSchema.safeParse(req.body);
    if (!parsed.success) {
      const details = parsed.error.issues.map((issue) => ({
        index: issue.path[1],
        address: req.body?.addresses?.[issue.path[1]],
        message: issue.message,
      }));
      res.status(400).json({ error: 'Invalid Stellar address', details, requestId: req.id });
      return;
    }
    const owners = parsed.data.addresses;
    const { rows } = await db.query(`SELECT * FROM ${table} WHERE owner=ANY($1::text[])`, [owners]);
    const found = new Map(rows.map((row) => [row.owner, item(row)]));
    res.json(Object.fromEntries(owners.map((owner) => [owner, found.get(owner) ?? null])));
  };
}
