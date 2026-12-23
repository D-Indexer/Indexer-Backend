import type { Pool } from 'pg';
import pool from '../db/client';
import { Folder } from '../types';
import { CursorOrder, ListCursor, encodeCursor } from '../http/cursor';

// Mirrors the constants of the same name in ../validation/schemas, which this
// file does not import: that module also pulls in @stellar/stellar-sdk and a
// set of pre-existing strict-mode type errors unrelated to folder lookups.
const FOLDER_NAME_MAX_LENGTH = 64;
const FOLDER_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*[a-z0-9]$|^[a-z0-9]$/;
const FOLDER_NAME_RESERVED = new Set(['admin', 'contract', 'system']);

type FolderRow = {
  owner: string;
  name: string;
  template_id: string | null;
  claimed_at: Date;
  updated_at: Date;
};

type ModerationRow = {
  state: string;
};

export type ModerationInfo = {
  hidden: boolean;
  state?: string;
};

export type FolderWithModeration = Folder & {
  moderation?: ModerationInfo;
};

function mapFolder(row: FolderRow): Folder {
  return {
    owner: row.owner,
    name: row.name,
    templateId: row.template_id === null ? null : Number(row.template_id),
    claimedAt: row.claimed_at,
    updatedAt: row.updated_at,
  };
}

const COLUMNS = 'owner, name, template_id, claimed_at, updated_at';

/**
 * Mirrors the `name_canonical` generated column in `database/schema.sql`
 * (`lower(normalize(name, NFKC))`) so a lookup can bind a parameter against
 * that indexed column instead of applying a function to it, which would
 * prevent the planner from using `idx_folders_name_canonical`.
 *
 * This must stay byte-for-byte equivalent to the SQL expression: if either
 * side changes, `Alice`, `alice` and Unicode-normalization variants of the
 * same name would stop resolving to the same folder.
 */
export function canonicalizeFolderName(name: string): string {
  return name.normalize('NFKC').toLowerCase();
}

/**
 * Hot SQL queries exported as named constants so query-plan regression tests
 * can run EXPLAIN against exactly the production SQL.
 */
export const FOLDER_BY_OWNER_QUERY = `SELECT ${COLUMNS} FROM folders WHERE owner = $1`;
export const FOLDER_BY_NAME_QUERY = `SELECT ${COLUMNS} FROM folders WHERE name_canonical = $1`;
export const FOLDER_BY_TEMPLATE_ID_QUERY = `SELECT ${COLUMNS} FROM folders WHERE template_id = $1`;
export const FOLDER_BY_LEDGER_QUERY = `SELECT ${COLUMNS} FROM folders WHERE ledger = $1`;

export async function getFolderByAddress(owner: string): Promise<Folder | null> {
  const { rows } = await pool.query<FolderRow>(`SELECT ${COLUMNS} FROM folders WHERE owner = $1`, [owner]);
  const row = rows[0];
  return row ? mapFolder(row) : null;
}

/**
 * Looks up a folder by name, case- and Unicode-normalization-insensitively
 * (#332): `Alice`, `alice`, and NFC/NFD encodings of the same characters all
 * resolve to the same folder, matching the on-chain claim that is
 * authoritative regardless of its byte form.
 */
export async function getFolderByName(name: string): Promise<FolderWithModeration | null> {
  const { rows } = await pool.query<FolderRow>(FOLDER_BY_NAME_QUERY, [canonicalizeFolderName(name)]);
  const row = rows[0];
  return row ? mapFolder(row) : null;
}

export type FolderPage = {
  items: Folder[];
  /** Cursor for the next page, or null when this is the last page. */
  nextCursor: string | null;
};

/**
 * Keyset page of folders ordered by `claimed_at` (ties broken by owner, so the
 * ordering is total). Hidden folders are excluded. The cursor is a strict
 * `(claimed_at, owner) > (cursor.at, cursor.owner)` comparison, which stays
 * stable when rows are inserted concurrently.
 */
export async function listFolders(options: {
  order: CursorOrder;
  limit: number;
  cursor?: ListCursor;
}): Promise<FolderPage> {
  const { order, limit, cursor } = options;
  const params: unknown[] = [];
  const where: string[] = ['NOT EXISTS (SELECT 1 FROM hidden_folders h WHERE h.owner = f.owner)'];

  if (cursor) {
    params.push(cursor.at, cursor.owner);
    where.push(`(f.${order}, f.owner) > ($1::timestamptz, $2)`);
  }
  params.push(limit + 1);

  const { rows } = await pool.query<FolderRow>(
    `SELECT ${COLUMNS} FROM folders f
      WHERE ${where.join(' AND ')}
      ORDER BY f.${order} ASC, f.owner ASC
      LIMIT $${params.length}`,
    params
  );

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ order, at: last.claimed_at.toISOString(), owner: last.owner })
      : null;

  return { items: page.map(mapFolder), nextCursor };
}

export type NameAvailability = {
  name: string;
  normalized: string;
  valid: boolean;
  available: boolean;
  reason?: string;
  indexedLedger: number | null;
};

export async function checkNameAvailability(name: string): Promise<NameAvailability> {
  const normalized = name.trim().toLowerCase();

  // Validate against contract rules
  if (normalized.length === 0) {
    return {
      name,
      normalized,
      valid: false,
      available: false,
      reason: 'Folder name is required',
      indexedLedger: null,
    };
  }
  if (normalized.length > FOLDER_NAME_MAX_LENGTH) {
    return {
      name,
      normalized,
      valid: false,
      available: false,
      reason: `Folder name must be at most ${FOLDER_NAME_MAX_LENGTH} characters`,
      indexedLedger: null,
    };
  }
  if (!FOLDER_NAME_REGEX.test(normalized)) {
    return {
      name,
      normalized,
      valid: false,
      available: false,
      reason: 'Folder name contains unsupported characters',
      indexedLedger: null,
    };
  }
  if (FOLDER_NAME_RESERVED.has(normalized)) {
    return {
      name,
      normalized,
      valid: false,
      available: false,
      reason: 'Folder name is reserved',
      indexedLedger: null,
    };
  }

  // Check availability in DB and fetch indexer cursor in parallel
  const [folderResult, stateResult] = await Promise.all([
    pool.query('SELECT 1 FROM folders WHERE lower(name) = $1 LIMIT 1', [normalized]),
    pool.query<{ value: string }>(`SELECT value FROM indexer_state WHERE key = 'lastLedger'`),
  ]);

  const available = folderResult.rowCount === 0;
  const indexedLedger = stateResult.rows[0] ? Number(stateResult.rows[0].value) : null;

  return { name, normalized, valid: true, available, indexedLedger };
}
