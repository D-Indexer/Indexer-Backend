import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import type { DecodedEvent } from './decode';

type Queryable = Pick<PoolClient, 'query'>;

export type LedgerDigest = { ledger: number; digest: string; events: number };

/** Refreshed by background probes rather than by events, so never part of the digest. */
const VOLATILE_COLUMNS = new Set(['live_until_ledger', 'ttl_checked_at']);
const CID_COLUMNS = new Set(['ipfs_cid', 'cid', 'cid_normalized']);

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** Rewrite a CIDv0 (`Qm…`) as CIDv1 base32; any other string is returned unchanged. */
export function canonicalCid(cid: string): string {
  if (!/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) return cid;
  let n = 0n;
  for (const char of cid) n = n * 58n + BigInt(BASE58.indexOf(char));
  // CIDv1 prefix (0x01), dag-pb codec (0x70), then the 34-byte sha2-256 multihash.
  const bytes = Buffer.from('0170' + n.toString(16).padStart(68, '0'), 'hex');
  let bits = 0;
  let value = 0;
  let out = 'b';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

/** Canonical encoding of a change; the rules are in docs/architecture.md#read-model-digest. */
export function canonicalEncode(value: unknown, key = ''): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (typeof value === 'string') return JSON.stringify(CID_COLUMNS.has(key) ? canonicalCid(value) : value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalEncode(item)).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .filter((name) => record[name] !== undefined && !VOLATILE_COLUMNS.has(name))
      .sort()
      .map((name) => `${JSON.stringify(name)}:${canonicalEncode(record[name], name)}`);
    return `{${fields.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function chainDigest(previous: string, change: unknown): string {
  return createHash('sha256').update(previous).update(canonicalEncode(change)).digest('hex');
}

/** Current rows of every read-model entity `event` can touch, as the handler left them. */
async function readChangedRows(db: Queryable, event: DecodedEvent): Promise<Record<string, string[]>> {
  const rows: Record<string, string[]> = {};
  const read = async (table: string, where: string, params: unknown[]) => {
    const result = await db.query(`SELECT * FROM ${table} WHERE ${where}`, params);
    rows[table] = result.rows.map((row) => canonicalEncode(row)).sort();
  };

  switch (event.topic) {
    case 'init':
      await read('admins', 'address = $1', [event.admin]);
      break;
    case 'adm_add':
      await read('admins', 'address = $1', [event.newAdmin]);
      break;
    case 'adm_rm':
      await read('admins', 'address = $1', [event.target]);
      break;
    case 'folder_cl':
      await read('folders', 'owner = $1 OR name = $2', [event.owner, event.folderName]);
      break;
    case 'tmpl_reg':
      await read('templates', 'id = $1', [event.templateId]);
      break;
    case 'port_transfer':
      await read('portfolios', 'owner IN ($1, $2)', [event.from, event.to]);
      break;
    default:
      await read('folders', 'owner = $1', [event.owner]);
      await read('portfolios', 'owner = $1', [event.owner]);
  }
  return rows;
}

/** Digest as of the end of `atLedger` (default: the latest). Null when nothing was applied by then. */
export async function readDigest(db: Pick<Pool, 'query'>, atLedger?: number): Promise<LedgerDigest | null> {
  const { rows } = await db.query<LedgerDigest>(
    `SELECT ledger, digest, events FROM ledger_digests
      ${atLedger === undefined ? '' : 'WHERE ledger <= $1'}
      ORDER BY ledger DESC LIMIT 1`,
    atLedger === undefined ? [] : [atLedger]
  );
  return rows[0] ?? null;
}

/**
 * Fold one applied event into the digest chain, inside the page transaction.
 * Chaining per event keeps the result independent of where pages split a ledger.
 * An event older than the newest digest (a late backfill) extends the newest one.
 */
export async function recordDigest(
  db: Queryable,
  event: DecodedEvent,
  meta: { id: string; ledger: number }
): Promise<LedgerDigest> {
  const previous = await readDigest(db as Pick<Pool, 'query'>);
  const ledger = Math.max(meta.ledger, previous?.ledger ?? 0);
  const digest = chainDigest(previous?.digest ?? '', {
    id: meta.id,
    ledger: meta.ledger,
    topic: event.topic,
    rows: await readChangedRows(db, event),
  });
  const { rows } = await db.query<LedgerDigest>(
    `INSERT INTO ledger_digests (ledger, digest, events) VALUES ($1, $2, 1)
     ON CONFLICT (ledger) DO UPDATE
       SET digest = EXCLUDED.digest, events = ledger_digests.events + 1
     RETURNING ledger, digest, events`,
    [ledger, digest]
  );
  return rows[0];
}
