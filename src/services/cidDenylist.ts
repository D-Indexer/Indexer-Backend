import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import pool from '../db/client';
import { normaliseCid } from './cid';

/**
 * Denylist key: SHA-256 (hex) of the canonical CID, so CIDv0 and CIDv1 forms of
 * the same content match and shared lists need not republish the CIDs.
 */
export function denylistKey(cid: string): string {
  return createHash('sha256')
    .update(normaliseCid(cid).cid ?? cid.trim())
    .digest('hex');
}

/** Whether a takedown entry exists for this CID (see src/cli/denylist.ts). */
export async function isCidDenylisted(cid: string, db: Pick<Pool, 'query'> = pool): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM cid_denylist WHERE cid_sha256 = $1', [denylistKey(cid)]);
  return rows.length > 0;
}
