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
 *   denylist perceptual add <hash> --reason <category> --reference <ref> --by <actor>
 *   denylist perceptual remove <hash> --by <actor> [--reference <ref>]
 *   denylist perceptual list [--limit <n>] [--offset <n>]
 *   denylist perceptual check <hash> [--threshold <n>]
 *
 * Examples:
 *   denylist add bafybeigdyrzt... --reason copyright --reference "DMCA-2024-001" --by ops@example.com
 *   denylist add 9f86d081884c7d65... --reason illegal --reference "court-order-42" --by legal@example.com
 *   denylist remove bafybeigdyrzt... --by ops@example.com --reference "appeal-granted"
 *   denylist list --limit 50
 *   denylist check bafybeigdyrzt...
 *   denylist perceptual add 0123456789abcdef --reason copyright --reference "DMCA-2024-002" --by ops@example.com
 *   denylist perceptual check 0123456789abcdef --threshold 6
 */

import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';

import { getDatabase } from '../db/index.js';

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

/**
 * Default maximum Hamming distance for perceptual hash matches (issue #377).
 */
export const DEFAULT_PERCEPTUAL_THRESHOLD = 6;

export interface PerceptualDenylistEntry {
  phash: string;
  reason: DenylistReasonCategory;
  reference: string;
  createdBy: string;
  createdAt: string;
}

export interface PerceptualAuditRecord {
  id: number;
  action: 'add' | 'remove' | 'match';
  phash: string;
  matchedPhash: string | null;
  distance: number | null;
  reason: DenylistReasonCategory | null;
  reference: string | null;
  actor: string;
  createdAt: string;
}

export interface PerceptualMatch {
  phash: string;
  distance: number;
  reason: DenylistReasonCategory;
  reference: string;
  createdBy: string;
  createdAt: string;
}

/**
 * Compute the community double-hash format for a CID: `sha256(CID)` as hex.
 */
export function sha256OfCid(cid: string): string {
  return createHash('sha256').update(cid, 'utf8').digest('hex');
}

const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;
const HEX_PHASH_RE = /^[a-f0-9]{16}$/i;

/**
 * Normalize a 64-bit perceptual hash supplied as 16 hex chars (or a BigInt)
 * into a canonical lowercase 16-char hex string.
 */
export function normalizePhash(input: string | bigint): string {
  if (typeof input === 'bigint') {
    if (input < 0n || input > 0xffffffffffffffffn) {
      throw new Error('Perceptual hash must fit in 64 bits');
    }
    return input.toString(16).padStart(16, '0');
  }
  const trimmed = input.trim().toLowerCase();
  if (!HEX_PHASH_RE.test(trimmed)) {
    throw new Error(`Invalid perceptual hash "${input}". Expected 16 hex characters (64-bit)`);
  }
  return trimmed;
}

/**
 * Hamming distance between two 64-bit perceptual hashes.
 */
export function hammingDistance(a: string | bigint, b: string | bigint): number {
  const x = typeof a === 'bigint' ? a : BigInt(`0x${normalizePhash(a)}`);
  const y = typeof b === 'bigint' ? b : BigInt(`0x${normalizePhash(b)}`);
  let diff = x ^ y;
  let count = 0;
  while (diff !== 0n) {
    diff &= diff - 1n;
    count += 1;
  }
  return count;
}

/**
 * In-memory BK-tree over 64-bit perceptual hashes. Lookups are O(log n) on
 * average and scale comfortably to 100k+ entries with sub-millisecond p99.
 */
export class PhashBkTree {
  private readonly children = new Map<bigint, Map<number, PhashBkTree>>();
  private readonly values: bigint[] = [];

  get size(): number {
    return this.values.length;
  }

  insert(hash: string | bigint): void {
    const value = typeof hash === 'bigint' ? hash : BigInt(`0x${normalizePhash(hash)}`);
    if (this.values.length === 0) {
      this.values.push(value);
      return;
    }
    let node: PhashBkTree = this;
    for (;;) {
      const dist = hammingDistance(node.values[0], value);
      if (dist === 0) {
        node.values.push(value);
        return;
      }
      let edges = node.children.get(node.values[0]);
      if (!edges) {
        edges = new Map();
        node.children.set(node.values[0], edges);
      }
      const next = edges.get(dist);
      if (next) {
        node = next;
      } else {
        const leaf = new PhashBkTree();
        leaf.values.push(value);
        edges.set(dist, leaf);
        return;
      }
    }
  }

  /**
   * Find all stored hashes within `threshold` Hamming distance of `query`.
   */
  search(query: string | bigint, threshold: number): Array<{ hash: bigint; distance: number }> {
    const target = typeof query === 'bigint' ? query : BigInt(`0x${normalizePhash(query)}`);
    const results: Array<{ hash: bigint; distance: number }> = [];
    if (this.values.length === 0) return results;
    const stack: PhashBkTree[] = [this];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const pivot = node.values[0];
      const dist = hammingDistance(pivot, target);
      if (dist <= threshold) {
        for (const v of node.values) {
          const d = hammingDistance(v, target);
          if (d <= threshold) results.push({ hash: v, distance: d });
        }
      }
      const edges = node.children.get(pivot);
      if (!edges) continue;
      const low = dist - threshold;
      const high = dist + threshold;
      for (const [edgeDist, child] of edges) {
        if (edgeDist >= low && edgeDist <= high) {
          stack.push(child);
        }
      }
    }
    return results;
  }
}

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
  return { cid: trimmed, cidSha256: sha256OfCid(trimmed) };
}

function assertReason(value: string): DenylistReasonCategory {
  if (!(DENYLIST_REASON_CATEGORIES as readonly string[]).includes(value)) {
    throw new Error(
      `Invalid reason "${value}". Expected one of: ${DENYLIST_REASON_CATEGORIES.join(', ')}`,
    );
  }
  return value as DenylistReasonCategory;
}

function requireOption(value: string | undefined, name: string): string {
  if (!value || !value.trim()) {
    throw new Error(`Missing required option --${name}`);
  }
  return value.trim();
}

/**
 * Add a denylist entry. Idempotent: re-adding an existing CID updates the
 * reason/reference and records a fresh audit row so the change is traceable.
 */
export async function addEntry(params: {
  identifier: string;
  reason: string;
  reference: string;
  actor: string;
}): Promise<DenylistEntry> {
  const { cid, cidSha256 } = normalizeIdentifier(params.identifier);
  const reason = assertReason(params.reason);
  const reference = requireOption(params.reference, 'reference');
  const actor = requireOption(params.actor, 'by');

  const db = await getDatabase();
  const now = new Date().toISOString();
  // Store the raw CID when known; otherwise store the sha256 as the cid column
  // value so lookups by either form succeed via the cid_sha256 index.
  const storedCid = cid ?? cidSha256;

  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO cid_denylist (cid, cid_sha256, reason, reference, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (cid_sha256) DO UPDATE SET
         reason = excluded.reason,
         reference = excluded.reference,
         created_by = excluded.created_by,
         created_at = excluded.created_at`,
      [storedCid, cidSha256, reason, reference, actor, now],
    );

    await tx.run(
      `INSERT INTO cid_denylist_audit
         (action, cid, cid_sha256, reason, reference, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['add', storedCid, cidSha256, reason, reference, actor, now],
    );
  });

  return {
    cid: storedCid,
    cidSha256,
    reason,
    reference,
    createdBy: actor,
    createdAt: now,
  };
}

/**
 * Remove a denylist entry. Returns true if an entry was removed, false if the
 * identifier was not present. Either way an audit row is recorded.
 */
export async function removeEntry(params: {
  identifier: string;
  actor: string;
  reference?: string;
}): Promise<boolean> {
  const { cid, cidSha256 } = normalizeIdentifier(params.identifier);
  const actor = requireOption(params.actor, 'by');
  const reference = params.reference?.trim() || null;
  const now = new Date().toISOString();

  const db = await getDatabase();
  let removed = false;

  await db.transaction(async (tx) => {
    const existing = await tx.get<{ cid: string }>(
      `SELECT cid FROM cid_denylist WHERE cid_sha256 = ?`,
      [cidSha256],
    );

    if (existing) {
      await tx.run(`DELETE FROM cid_denylist WHERE cid_sha256 = ?`, [cidSha256]);
      removed = true;
    }

    await tx.run(
      `INSERT INTO cid_denylist_audit
         (action, cid, cid_sha256, reason, reference, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['remove', existing?.cid ?? cid ?? cidSha256, cidSha256, null, reference, actor, now],
    );
  });

  return removed;
}

/**
 * Check whether an identifier is currently denylisted.
 */
export async function isDenylisted(identifier: string): Promise<boolean> {
  const { cidSha256 } = normalizeIdentifier(identifier);
  const db = await getDatabase();
  const row = await db.get<{ cid: string }>(
    `SELECT cid FROM cid_denylist WHERE cid_sha256 = ?`,
    [cidSha256],
  );
  return Boolean(row);
}

/**
 * Add a perceptual denylist entry (issue #377). Idempotent on the hash.
 */
export async function addPerceptualEntry(params: {
  phash: string;
  reason: string;
  reference: string;
  actor: string;
}): Promise<PerceptualDenylistEntry> {
  const phash = normalizePhash(params.phash);
  const reason = assertReason(params.reason);
  const reference = requireOption(params.reference, 'reference');
  const actor = requireOption(params.actor, 'by');
  const now = new Date().toISOString();

  const db = await getDatabase();
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO perceptual_denylist (phash, reason, reference, created_by, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (phash) DO UPDATE SET
         reason = excluded.reason,
         reference = excluded.reference,
         created_by = excluded.created_by,
         created_at = excluded.created_at`,
      [phash, reason, reference, actor, now],
    );
    await tx.run(
      `INSERT INTO perceptual_denylist_audit
         (action, phash, matched_phash, distance, reason, reference, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['add', phash, null, null, reason, reference, actor, now],
    );
  });

  return { phash, reason, reference, createdBy: actor, createdAt: now };
}

/**
 * Remove a perceptual denylist entry. Returns true if an entry was removed.
 */
export async function removePerceptualEntry(params: {
  phash: string;
  actor: string;
  reference?: string;
}): Promise<boolean> {
  const phash = normalizePhash(params.phash);
  const actor = requireOption(params.actor, 'by');
  const reference = params.reference?.trim() || null;
  const now = new Date().toISOString();

  const db = await getDatabase();
  let removed = false;
  await db.transaction(async (tx) => {
    const existing = await tx.get<{ phash: string }>(
      `SELECT phash FROM perceptual_denylist WHERE phash = ?`,
      [phash],
    );
    if (existing) {
      await tx.run(`DELETE FROM perceptual_denylist WHERE phash = ?`, [phash]);
      removed = true;
    }
    await tx.run(
      `INSERT INTO perceptual_denylist_audit
         (action, phash, matched_phash, distance, reason, reference, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ['remove', phash, null, null, null, reference, actor, now],
    );
  });
  return removed;
}

/**
 * List perceptual denylist entries, newest first.
 */
export async function listPerceptualEntries(params: {
  limit?: number;
  offset?: number;
} = {}): Promise<PerceptualDenylistEntry[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 1000));
  const offset = Math.max(0, params.offset ?? 0);
  const db = await getDatabase();
  const rows = await db.all<{
    phash: string;
    reason: DenylistReasonCategory;
    reference: string;
    created_by: string;
    created_at: string;
  }>(
    `SELECT phash, reason, reference, created_by, created_at
       FROM perceptual_denylist
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?`,
    [limit, offset],
  );
  return rows.map((r) => ({
    phash: r.phash,
    reason: r.reason,
    reference: r.reference,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }));
}

/**
 * List perceptual denylist audit records, newest first.
 */
export async function listPerceptualAudit(params: {
  limit?: number;
  offset?: number;
} = {}): Promise<PerceptualAuditRecord[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 1000));
  const offset = Math.max(0, params.offset ?? 0);
  const db = await getDatabase();
  const rows = await db.all<{
    id: number;
    action: 'add' | 'remove' | 'match';
    phash: string;
    matched_phash: string | null;
    distance: number | null;
    reason: DenylistReasonCategory | null;
    reference: string | null;
    actor: string;
    created_at: string;
  }>(
    `SELECT id, action, phash, matched_phash, distance, reason, reference, actor, created_at
       FROM perceptual_denylist_audit
      ORDER BY id DESC
      LIMIT ? OFFSET ?`,
    [limit, offset],
  );
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    phash: r.phash,
    matchedPhash: r.matched_phash,
    distance: r.distance,
    reason: r.reason,
    reference: r.reference,
    actor: r.actor,
    createdAt: r.created_at,
  }));
}

/**
 * Check a perceptual hash against the denylist. Returns the closest match
 * within `threshold` (default 6) or null. When a match is found an audit row
 * is recorded so rejections are traceable.
 */
export async function checkPerceptualHash(
  phashInput: string,
  options: { threshold?: number; actor?: string } = {},
): Promise<PerceptualMatch | null> {
  const phash = normalizePhash(phashInput);
  const threshold = Math.max(0, Math.min(options.threshold ?? DEFAULT_PERCEPTUAL_THRESHOLD, 64));
  const db = await getDatabase();

  // Load the denylist into a BK-tree. For 100k entries this is a few MB and
  // lookups are O(log n) on average, well under the 10 ms p99 budget.
  const rows = await db.all<{
    phash: string;
    reason: DenylistReasonCategory;
    reference: string;
    created_by: string;
    created_at: string;
  }>(`SELECT phash, reason, reference, created_by, created_at FROM perceptual_denylist`);

  const tree = new PhashBkTree();
  const byHash = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const normalized = normalizePhash(row.phash);
    tree.insert(normalized);
    byHash.set(normalized, row);
  }

  const candidates = tree.search(phash, threshold);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => a.distance - b.distance);
  const best = candidates[0];
  const bestHex = best.hash.toString(16).padStart(16, '0');
  const row = byHash.get(bestHex);
  if (!row) return null;

  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO perceptual_denylist_audit
       (action, phash, matched_phash, distance, reason, reference, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['match', phash, bestHex, best.distance, row.reason, row.reference, options.actor ?? 'system', now],
  );

  return {
    phash: bestHex,
    distance: best.distance,
    reason: row.reason,
    reference: row.reference,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/**
 * List current denylist entries, newest first.
 */
export async function listEntries(params: {
  limit?: number;
  offset?: number;
} = {}): Promise<DenylistEntry[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 1000));
  const offset = Math.max(0, params.offset ?? 0);
  const db = await getDatabase();
  const rows = await db.all<{
    cid: string;
    cid_sha256: string;
    reason: DenylistReasonCategory;
    reference: string;
    created_by: string;
    created_at: string;
  }>(
    `SELECT cid, cid_sha256, reason, reference, created_by, created_at
       FROM cid_denylist
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?`,
    [limit, offset],
  );
  return rows.map((r) => ({
    cid: r.cid,
    cidSha256: r.cid_sha256,
    reason: r.reason,
    reference: r.reference,
    createdBy: r.created_by,
    createdAt: r.created_at,
  }));
}

/**
 * List audit records for the denylist, newest first.
 */
export async function listAudit(params: {
  limit?: number;
  offset?: number;
} = {}): Promise<DenylistAuditRecord[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 1000));
  const offset = Math.max(0, params.offset ?? 0);
  const db = await getDatabase();
  const rows = await db.all<{
    id: number;
    action: 'add' | 'remove';
    cid: string;
    cid_sha256: string;
    reason: DenylistReasonCategory | null;
    reference: string | null;
    actor: string;
    created_at: string;
  }>(
    `SELECT id, action, cid, cid_sha256, reason, reference, actor, created_at
       FROM cid_denylist_audit
      ORDER BY id DESC
      LIMIT ? OFFSET ?`,
    [limit, offset],
  );
  return rows.map((r) => ({
    id: r.id,
    action: r.action,
    cid: r.cid,
    cidSha256: r.cid_sha256,
    reason: r.reason,
    reference: r.reference,
    actor: r.actor,
    createdAt: r.created_at,
  }));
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
      '  denylist perceptual add <hash> --reason <category> --reference <ref> --by <actor>',
      '  denylist perceptual remove <hash> --by <actor> [--reference <ref>]',
      '  denylist perceptual list [--limit <n>] [--offset <n>]',
      '  denylist perceptual audit [--limit <n>] [--offset <n>]',
      '  denylist perceptual check <hash> [--threshold <n>]',
      '',
      `Reason categories: ${DENYLIST_REASON_CATEGORIES.join(', ')}`,
      '',
    ].join('\n'),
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
        `Added denylist entry: cid=${entry.cid} sha256=${entry.cidSha256} reason=${entry.reason} reference=${entry.reference}\n`,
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
        removed
          ? `Removed denylist entry for ${identifier}\n`
          : `No denylist entry found for ${identifier}\n`,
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
          `${e.createdAt}\t${e.reason}\t${e.cid}\t${e.cidSha256}\t${e.reference}\t${e.createdBy}\n`,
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
          `${r.createdAt}\t${r.action}\t${r.cid}\t${r.cidSha256}\t${r.reason ?? '-'}\t${r.reference ?? '-'}\t${r.actor}\n`,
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

    case 'perceptual': {
      const [sub, ...subRest] = rest;
      if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
        printUsage();
        return sub ? 0 : 1;
      }
      switch (sub) {
        case 'add': {
          const { values, positionals } = parseArgs({
            args: subRest,
            allowPositionals: true,
            options: {
              reason: { type: 'string' },
              reference: { type: 'string' },
              by: { type: 'string' },
            },
          });
          const phash = positionals[0];
          if (!phash) {
            throw new Error('Missing <hash> argument');
          }
          const entry = await addPerceptualEntry({
            phash,
            reason: requireOption(values.reason, 'reason'),
            reference: requireOption(values.reference, 'reference'),
            actor: requireOption(values.by, 'by'),
          });
          process.stdout.write(
            `Added perceptual denylist entry: phash=${entry.phash} reason=${entry.reason} reference=${entry.reference}\n`,
          );
          return 0;
        }

        case 'remove': {
          const { values, positionals } = parseArgs({
            args: subRest,
            allowPositionals: true,
            options: {
              by: { type: 'string' },
              reference: { type: 'string' },
            },
          });
          const phash = positionals[0];
          if (!phash) {
            throw new Error('Missing <hash> argument');
          }
          const removed = await removePerceptualEntry({
            phash,
            actor: requireOption(values.by, 'by'),
            reference: values.reference,
          });
          process.stdout.write(
            removed
              ? `Removed perceptual denylist entry for ${phash}\n`
              : `No perceptual denylist entry found for ${phash}\n`,
          );
          return removed ? 0 : 2;
        }

        case 'list': {
          const { values } = parseArgs({
            args: subRest,
            options: {
              limit: { type: 'string' },
              offset: { type: 'string' },
            },
          });
          const entries = await listPerceptualEntries({
            limit: values.limit ? Number(values.limit) : undefined,
            offset: values.offset ? Number(values.offset) : undefined,
          });
          if (entries.length === 0) {
            process.stdout.write('No perceptual denylist entries.\n');
            return 0;
          }
          for (const e of entries) {
            process.stdout.write(
              `${e.createdAt}\t${e.reason}\t${e.phash}\t${e.reference}\t${e.createdBy}\n`,
            );
          }
          return 0;
        }

        case 'audit': {
          const { values } = parseArgs({
            args: subRest,
            options: {
              limit: { type: 'string' },
              offset: { type: 'string' },
            },
          });
          const records = await listPerceptualAudit({
            limit: values.limit ? Number(values.limit) : undefined,
            offset: values.offset ? Number(values.offset) : undefined,
          });
          if (records.length === 0) {
            process.stdout.write('No perceptual audit records.\n');
            return 0;
          }
          for (const r of records) {
            process.stdout.write(
              `${r.createdAt}\t${r.action}\t${r.phash}\t${r.matchedPhash ?? '-'}\t${r.distance ?? '-'}\t${r.reason ?? '-'}\t${r.reference ?? '-'}\t${r.actor}\n`,
            );
          }
          return 0;
        }

        case 'check': {
          const { values, positionals } = parseArgs({
            args: subRest,
            allowPositionals: true,
            options: {
              threshold: { type: 'string' },
            },
          });
          const phash = positionals[0];
          if (!phash) {
            throw new Error('Missing <hash> argument');
          }
          const threshold = values.threshold
            ? Number(values.threshold)
            : DEFAULT_PERCEPTUAL_THRESHOLD;
          if (!Number.isFinite(threshold) || threshold < 0 || threshold > 64) {
            throw new Error('Threshold must be a number between 0 and 64');
          }
          const match = await checkPerceptualHash(phash, { threshold, actor: 'cli' });
          if (match) {
            process.stdout.write(
              `denylisted\tmatched=${match.phash}\tdistance=${match.distance}\treason=${match.reason}\treference=${match.reference}\n`,
            );
            return 0;
          }
          process.stdout.write('allowed\n');
          return 1;
        }

        default:
          process.stderr.write(`Unknown perceptual command: ${sub}\n`);
          printUsage();
          return 1;
      }
    }

    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      printUsage();
      return 1;
  }
}

// Only run when invoked directly (not when imported by tests).
const isDirectInvocation =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  /denylist\.(ts|js|mjs|cjs)$/.test(process.argv[1]);

if (isDirectInvocation) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Error: ${message}\n`);
      process.exitCode = 1;
    });
}

export { main };