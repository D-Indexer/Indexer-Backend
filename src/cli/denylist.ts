#!/usr/bin/env node
/**
 * CID denylist management CLI (issue #213).
 *
 * Provides an auditable way to add and remove CID denylist entries used to
 * enforce takedowns across upload, gateway proxy, reconciler and API layers.
 *
 * Entries may be provided either as a raw CID or as the community
 * double-hash format `sha256(CID)` (hex), so shared lists can be applied
 * without republishing the underlying CIDs.
 *
 * Usage:
 *   denylist add <cid-or-sha256> --reason <category> --reference <ref> --by <actor>
 *   denylist remove <cid-or-sha256> --by <actor> [--reference <ref>]
 *   denylist list [--limit <n>] [--offset <n>]
 *   denylist check <cid-or-sha256>
 *
 * Examples:
 *   denylist add bafybeigdyrzt... --reason copyright --reference "DMCA-2024-001" --by ops@example.com
 *   denylist add 9f86d081884c7d65... --reason illegal --reference "court-order-42" --by legal@example.com
 *   denylist remove bafybeigdyrzt... --by ops@example.com --reference "appeal-granted"
 *   denylist list --limit 50
 *   denylist check bafybeigdyrzt...
 */

import { parseArgs } from 'node:util';

import type { Pool, PoolClient } from 'pg';
import pool, { closeDefaultPool } from '../db/client';
import { normaliseCid } from '../services/cid';
import { denylistKey } from '../services/cidDenylist';

/**
 * Allowed reason categories for a denylist entry. Kept intentionally small so
 * audit reports can be grouped reliably.
 */
export const DENYLIST_REASON_CATEGORIES = [
  'copyright',
  'illegal',
  'personal-data',
  'abuse',
  'other',
] as const;

export type DenylistReasonCategory = (typeof DENYLIST_REASON_CATEGORIES)[number];

export interface DenylistEntry {
  cid: string;
  cidSha256: string;
  reason: DenylistReasonCategory;
  reference: string;
  createdBy: string;
  createdAt: string;
}

export interface DenylistAuditRecord {
  id: number;
  action: 'add' | 'remove';
  cid: string;
  cidSha256: string;
  reason: DenylistReasonCategory | null;
  reference: string | null;
  actor: string;
  createdAt: string;
}

const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;

/**
 * Normalize a user-supplied identifier into both the raw CID (when known) and
 * the sha256 form. If the input is a 64-char hex string it is treated as an
 * already-hashed CID (double-hash format); otherwise it is treated as a raw
 * CID and hashed locally.
 */
export function normalizeIdentifier(input: string): { cid: string | null; cidSha256: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Identifier must not be empty');
  }
  if (HEX_SHA256_RE.test(trimmed)) {
    return { cid: null, cidSha256: trimmed.toLowerCase() };
  }
  return { cid: normaliseCid(trimmed).cid ?? trimmed, cidSha256: denylistKey(trimmed) };
}

function assertReason(value: string): DenylistReasonCategory {
  if (!(DENYLIST_REASON_CATEGORIES as readonly string[]).includes(value)) {
    throw new Error(`Invalid reason "${value}". Expected one of: ${DENYLIST_REASON_CATEGORIES.join(', ')}`);
  }
  return value as DenylistReasonCategory;
}

function requireOption(value: string | undefined, name: string): string {
  if (!value || !value.trim()) {
    throw new Error(`Missing required option --${name}`);
  }
  return value.trim();
}

async function inTransaction<T>(
  db: Pick<Pool, 'connect'>,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

const INSERT_AUDIT = `INSERT INTO cid_denylist_audit (action, cid, cid_sha256, reason, reference, actor)
       VALUES ($1, $2, $3, $4, $5, $6)`;

const ENTRY_COLUMNS = `cid, cid_sha256 AS "cidSha256", reason, reference, created_by AS "createdBy",
            created_at::text AS "createdAt"`;

/**
 * Add a denylist entry. Idempotent: re-adding an existing CID updates the
 * reason/reference and records a fresh audit row so the change is traceable.
 */
export async function addEntry(
  params: { identifier: string; reason: string; reference: string; actor: string },
  db: Pick<Pool, 'connect'> = pool
): Promise<DenylistEntry> {
  const { cid, cidSha256 } = normalizeIdentifier(params.identifier);
  const reason = assertReason(params.reason);
  const reference = requireOption(params.reference, 'reference');
  const actor = requireOption(params.actor, 'by');
  // Store the raw CID when known; otherwise store the sha256 as the cid column
  // value so lookups by either form succeed via the cid_sha256 index.
  const storedCid = cid ?? cidSha256;

  return inTransaction(db, async (client) => {
    const { rows } = await client.query<DenylistEntry>(
      `INSERT INTO cid_denylist (cid, cid_sha256, reason, reference, created_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (cid_sha256) DO UPDATE SET
         reason = EXCLUDED.reason,
         reference = EXCLUDED.reference,
         created_by = EXCLUDED.created_by,
         created_at = NOW()
       RETURNING ${ENTRY_COLUMNS}`,
      [storedCid, cidSha256, reason, reference, actor]
    );
    await client.query(INSERT_AUDIT, ['add', storedCid, cidSha256, reason, reference, actor]);
    const [entry] = rows;
    if (!entry) throw new Error('Denylist entry was not stored');
    return entry;
  });
}

/**
 * Remove a denylist entry. Returns true if an entry was removed, false if the
 * identifier was not present. Either way an audit row is recorded.
 */
export async function removeEntry(
  params: { identifier: string; actor: string; reference?: string | undefined },
  db: Pick<Pool, 'connect'> = pool
): Promise<boolean> {
  const { cid, cidSha256 } = normalizeIdentifier(params.identifier);
  const actor = requireOption(params.actor, 'by');
  const reference = params.reference?.trim() || null;

  return inTransaction(db, async (client) => {
    const { rows } = await client.query<{ cid: string }>(
      'DELETE FROM cid_denylist WHERE cid_sha256 = $1 RETURNING cid',
      [cidSha256]
    );
    const removed = rows[0];
    await client.query(INSERT_AUDIT, [
      'remove',
      removed?.cid ?? cid ?? cidSha256,
      cidSha256,
      null,
      reference,
      actor,
    ]);
    return removed !== undefined;
  });
}

/**
 * Check whether an identifier is currently denylisted.
 */
export async function isDenylisted(identifier: string, db: Pick<Pool, 'query'> = pool): Promise<boolean> {
  const { cidSha256 } = normalizeIdentifier(identifier);
  const { rows } = await db.query('SELECT 1 FROM cid_denylist WHERE cid_sha256 = $1', [cidSha256]);
  return rows.length > 0;
}

interface PageParams {
  limit?: number | undefined;
  offset?: number | undefined;
}

const pageValues = ({ limit = 100, offset = 0 }: PageParams): [number, number] => [
  Math.max(1, Math.min(limit, 1000)),
  Math.max(0, offset),
];

/**
 * List current denylist entries, newest first.
 */
export async function listEntries(
  params: PageParams = {},
  db: Pick<Pool, 'query'> = pool
): Promise<DenylistEntry[]> {
  const { rows } = await db.query<DenylistEntry>(
    `SELECT ${ENTRY_COLUMNS}
       FROM cid_denylist
      ORDER BY created_at DESC, cid_sha256
      LIMIT $1 OFFSET $2`,
    pageValues(params)
  );
  return rows;
}

/**
 * List audit records for the denylist, newest first.
 */
export async function listAudit(
  params: PageParams = {},
  db: Pick<Pool, 'query'> = pool
): Promise<DenylistAuditRecord[]> {
  const { rows } = await db.query<DenylistAuditRecord>(
    `SELECT id::int, action, cid, cid_sha256 AS "cidSha256", reason, reference, actor,
            created_at::text AS "createdAt"
       FROM cid_denylist_audit
      ORDER BY id DESC
      LIMIT $1 OFFSET $2`,
    pageValues(params)
  );
  return rows;
}

function printUsage(): void {
  process.stderr.write(
    [
      'Usage:',
      '  denylist add <cid-or-sha256> --reason <category> --reference <ref> --by <actor>',
      '  denylist remove <cid-or-sha256> --by <actor> [--reference <ref>]',
      '  denylist list [--limit <n>] [--offset <n>]',
      '  denylist audit [--limit <n>] [--offset <n>]',
      '  denylist check <cid-or-sha256>',
      '',
      `Reason categories: ${DENYLIST_REASON_CATEGORIES.join(', ')}`,
      '',
    ].join('\n')
  );
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    printUsage();
    return command ? 0 : 1;
  }

  switch (command) {
    case 'add': {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          reason: { type: 'string' },
          reference: { type: 'string' },
          by: { type: 'string' },
        },
      });
      const identifier = positionals[0];
      if (!identifier) {
        throw new Error('Missing <cid-or-sha256> argument');
      }
      const entry = await addEntry({
        identifier,
        reason: requireOption(values.reason, 'reason'),
        reference: requireOption(values.reference, 'reference'),
        actor: requireOption(values.by, 'by'),
      });
      process.stdout.write(
        `Added denylist entry: cid=${entry.cid} sha256=${entry.cidSha256} reason=${entry.reason} reference=${entry.reference}\n`
      );
      return 0;
    }

    case 'remove': {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          by: { type: 'string' },
          reference: { type: 'string' },
        },
      });
      const identifier = positionals[0];
      if (!identifier) {
        throw new Error('Missing <cid-or-sha256> argument');
      }
      const removed = await removeEntry({
        identifier,
        actor: requireOption(values.by, 'by'),
        reference: values.reference,
      });
      process.stdout.write(
        removed ? `Removed denylist entry for ${identifier}\n` : `No denylist entry found for ${identifier}\n`
      );
      return removed ? 0 : 2;
    }

    case 'list': {
      const { values } = parseArgs({
        args: rest,
        options: {
          limit: { type: 'string' },
          offset: { type: 'string' },
        },
      });
      const entries = await listEntries({
        limit: values.limit ? Number(values.limit) : undefined,
        offset: values.offset ? Number(values.offset) : undefined,
      });
      if (entries.length === 0) {
        process.stdout.write('No denylist entries.\n');
        return 0;
      }
      for (const e of entries) {
        process.stdout.write(
          `${e.createdAt}\t${e.reason}\t${e.cid}\t${e.cidSha256}\t${e.reference}\t${e.createdBy}\n`
        );
      }
      return 0;
    }

    case 'audit': {
      const { values } = parseArgs({
        args: rest,
        options: {
          limit: { type: 'string' },
          offset: { type: 'string' },
        },
      });
      const records = await listAudit({
        limit: values.limit ? Number(values.limit) : undefined,
        offset: values.offset ? Number(values.offset) : undefined,
      });
      if (records.length === 0) {
        process.stdout.write('No audit records.\n');
        return 0;
      }
      for (const r of records) {
        process.stdout.write(
          `${r.createdAt}\t${r.action}\t${r.cid}\t${r.cidSha256}\t${r.reason ?? '-'}\t${r.reference ?? '-'}\t${r.actor}\n`
        );
      }
      return 0;
    }

    case 'check': {
      const { positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {},
      });
      const identifier = positionals[0];
      if (!identifier) {
        throw new Error('Missing <cid-or-sha256> argument');
      }
      const denied = await isDenylisted(identifier);
      process.stdout.write(denied ? 'denylisted\n' : 'allowed\n');
      return denied ? 0 : 1;
    }

    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      printUsage();
      return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 1;
    })
    .finally(closeDefaultPool);
}

export { main };
