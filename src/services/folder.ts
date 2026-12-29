import type { Pool } from 'pg';
import pool from '../db/client';
import { Folder } from '../types';
import { ListCursor, encodeCursor } from '../http/cursor';
import { FOLDER_NAME_MAX_LENGTH, FOLDER_NAME_REGEX, FOLDER_NAME_RESERVED } from '../validation/schemas';
import { assertIndexedLedger } from './ledgerRange';

type FolderRow = {
  owner: string;
  name: string;
  template_id: string | null;
  claimed_at: Date;
  updated_at: Date;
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
export const FOLDER_BY_NAME_QUERY = `SELECT ${COLUMNS} FROM folders WHERE lower(name) = lower($1)`;
export const FOLDER_BY_TEMPLATE_ID_QUERY = `SELECT ${COLUMNS} FROM folders WHERE template_id = $1`;

/** Folder state as of the end of ledger $2, keyed by `column`. */
const folderAtLedgerSql = (column: 'f.owner = $1' | 'lower(v.name) = lower($1)') =>
  `SELECT v.owner, v.name, v.template_id, f.claimed_at,
          COALESCE(
            (SELECT e.ledger_closed_at FROM contract_events e WHERE e.ledger = v.from_ledger LIMIT 1),
            f.claimed_at
          ) AS updated_at
     FROM folder_versions v
     JOIN folders f ON f.owner = v.owner
    WHERE ${column}
      AND v.name IS NOT NULL
      AND v.from_ledger <= $2
      AND (v.to_ledger IS NULL OR v.to_ledger > $2)`;

/** Columns folders can be paged by. */
export type FolderOrder = 'claimed_at' | 'updated_at';

export type FolderPage = {
  items: Folder[];
  /** Cursor for the next page, or null when this is the last page. */
  nextCursor: string | null;
  /** Folders across all pages. */
  total: ListingTotal;
};

export type NameAvailability = {
  name: string;
  normalized: string;
  valid: boolean;
  available: boolean;
  reason?: string;
  indexedLedger: number | null;
};

export interface FolderService {
  getFolderByAddress(owner: string, atLedger?: number): Promise<Folder | null>;
  getFolderByName(name: string, atLedger?: number): Promise<Folder | null>;
  listFolders(options: { order: FolderOrder; limit: number; cursor?: ListCursor }): Promise<FolderPage>;
  checkNameAvailability(name: string): Promise<NameAvailability>;
}

export function createFolderService({ db }: { db: Pick<Pool, 'query'> }): FolderService {
  async function getFolder(sql: string, key: string): Promise<Folder | null> {
    const { rows } = await db.query<FolderRow>(sql, [key]);
    return rows[0] ? mapFolder(rows[0]) : null;
  }

  async function getFolderAtLedger(sql: string, key: string, ledger: number): Promise<Folder | null> {
    await assertIndexedLedger(db, ledger);
    const { rows } = await db.query<FolderRow>(sql, [key, ledger]);
    return rows[0] ? mapFolder(rows[0]) : null;
  }

  /**
   * Keyset page of folders ordered by `claimed_at` (ties broken by owner, so the
   * ordering is total). Hidden folders are excluded. The cursor is a strict
   * `(claimed_at, owner) > (cursor.at, cursor.owner)` comparison, which stays
   * stable when rows are inserted concurrently.
   */
  async function listFolders(options: {
    order: FolderOrder;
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

    const { rows } = await db.query<FolderRow>(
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
        ? encodeCursor({ order, at: last[order].toISOString(), owner: last.owner })
        : null;

    return { items: page.map(mapFolder), nextCursor };
  }

  async function checkNameAvailability(name: string): Promise<NameAvailability> {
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
      db.query('SELECT 1 FROM folders WHERE lower(name) = $1 LIMIT 1', [normalized]),
      db.query<{ value: string }>(`SELECT value FROM indexer_state WHERE key = 'last_ledger'`),
    ]);

    const available = folderResult.rowCount === 0;
    const indexedLedger = stateResult.rows[0] ? Number(stateResult.rows[0].value) : null;

    return { name, normalized, valid: true, available, indexedLedger };
  }

  return {
    getFolderByAddress: (owner, atLedger) =>
      atLedger === undefined
        ? getFolder(FOLDER_BY_OWNER_QUERY, owner)
        : getFolderAtLedger(folderAtLedgerSql('f.owner = $1'), owner, atLedger),
    getFolderByName: (name, atLedger) =>
      atLedger === undefined
        ? getFolder(FOLDER_BY_NAME_QUERY, name)
        : getFolderAtLedger(folderAtLedgerSql('lower(v.name) = lower($1)'), name, atLedger),
    listFolders,
    checkNameAvailability,
  };
}

/** Service on the process-wide pool, for callers outside the composition root. */
export const { getFolderByAddress, getFolderByName, listFolders, checkNameAvailability } =
  createFolderService({ db: pool });
