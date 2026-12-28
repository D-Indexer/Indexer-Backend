import type { Pool } from 'pg';
import { Folder, Portfolio, Template } from '../types';
import { getTemplatesByIds } from './template';
import { getFoldersByOwners } from './folder';

type PortfolioRow = {
  token_id: string | number;
  owner: string;
  template_id: string;
  ipfs_cid: string | null;
  ipfs_cid_raw: string | null;
  cid_valid: boolean;
  minted_at: Date;
  updated_at: Date;
};

export const GET_PORTFOLIO_SQL =
  'SELECT owner, template_id, ipfs_cid, minted_at, updated_at FROM portfolios WHERE owner = $1';

function mapPortfolio(row: PortfolioRow): Portfolio {
  return {
    tokenId: Number(row.token_id),
    owner: row.owner,
    templateId: Number(row.template_id),
    ipfsCid: row.ipfs_cid,
    ipfsCidRaw: row.ipfs_cid_raw,
    cidValid: row.cid_valid,
    mintedAt: row.minted_at,
    updatedAt: row.updated_at,
  };
}

function mapPortfolioVersion(row: PortfolioVersionRow): PortfolioVersion {
  return {
    owner: row.owner,
    version: Number(row.version),
    ipfsCid: row.ipfs_cid,
    templateId: Number(row.template_id),
    eventId: row.event_id,
    at: row.at,
  };
}

function mapPortfolioAtLedger(row: PortfolioAtLedgerRow): PortfolioAtLedger {
  return {
    ...mapPortfolio(row),
    fromLedger: Number(row.from_ledger),
    toLedger: row.to_ledger === null ? null : Number(row.to_ledger),
  };
}

function normaliseLimit(limit?: number): number {
  if (limit === undefined || limit === null || Number.isNaN(limit)) {
    return DEFAULT_LIMIT;
  }
  const n = Math.floor(limit);
  if (n <= 0) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

function encodeVersionCursor(version: number): string {
  return Buffer.from(`v:${version}`, 'utf8').toString('base64url');
}

function decodeVersionCursor(cursor: string): number {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const match = /^v:(\d+)$/.exec(decoded);
    if (!match) throw new Error('bad cursor');
    return Number(match[1]);
  } catch {
    throw new InvalidLedgerError('Invalid pagination cursor');
  }
}

export async function getPortfolio(owner: string): Promise<Portfolio | null> {
  const { rows } = await pool.query<PortfolioRow>(
    'SELECT token_id, owner, template_id, ipfs_cid, minted_at, updated_at FROM portfolios WHERE owner = $1',
    [owner]
  );
  const row = rows[0];
  return row ? mapPortfolio(row) : null;
}

export async function getPortfoliosByOwners(
  owners: readonly string[],
  db: Pick<Pool, 'query'> = pool,
): Promise<Map<string, Portfolio>> {
  const unique = Array.from(new Set(owners));
  const map = new Map<string, Portfolio>();
  if (unique.length === 0) return map;

  const { rows } = await db.query<PortfolioRow>(
    'SELECT token_id, owner, template_id, ipfs_cid, ipfs_cid_raw, cid_valid, minted_at, updated_at FROM portfolios WHERE owner = ANY($1)',
    [unique],
  );
  for (const row of rows) {
    map.set(row.owner, mapPortfolio(row));
  }
  return map;
}

export async function getPortfoliosByTemplateIds(
  templateIds: readonly number[],
  db: Pick<Pool, 'query'> = pool,
): Promise<Map<number, Portfolio[]>> {
  const unique = Array.from(new Set(templateIds));
  const map = new Map<number, Portfolio[]>();
  if (unique.length === 0) return map;

  const { rows } = await db.query<PortfolioRow>(
    'SELECT token_id, owner, template_id, ipfs_cid, ipfs_cid_raw, cid_valid, minted_at, updated_at FROM portfolios WHERE template_id = ANY($1) ORDER BY minted_at ASC, token_id ASC',
    [unique],
  );
  for (const row of rows) {
    const portfolio = mapPortfolio(row);
    const list = map.get(portfolio.templateId) ?? [];
    list.push(portfolio);
    map.set(portfolio.templateId, list);
  }
  return map;
}

export type ExpandedPortfolio = Portfolio & {
  template?: Template | null;
  folder?: Folder | null;
};

/**
 * Batch-expand related resources (`template`, `folder`) for a list of
 * portfolios using `WHERE ... = ANY($1)` queries (never N+1).
 */
export async function expandPortfolios(
  portfolios: readonly Portfolio[],
  include: readonly string[],
  db: Pick<Pool, 'query'> = pool,
): Promise<ExpandedPortfolio[]> {
  if (portfolios.length === 0 || include.length === 0) {
    return portfolios.map((p) => ({ ...p }));
  }

  const includeSet = new Set(include);
  const [templatesById, foldersByOwner] = await Promise.all([
    includeSet.has('template')
      ? getTemplatesByIds(
          portfolios.map((p) => p.templateId),
          db,
        )
      : Promise.resolve(new Map<number, Template>()),
    includeSet.has('folder')
      ? getFoldersByOwners(
          portfolios.map((p) => p.owner),
          db,
        )
      : Promise.resolve(new Map<string, Folder>()),
  ]);

  return portfolios.map((portfolio) => {
    const expanded: ExpandedPortfolio = { ...portfolio };
    if (includeSet.has('template')) {
      expanded.template = templatesById.get(portfolio.templateId) ?? null;
    }
    if (includeSet.has('folder')) {
      expanded.folder = foldersByOwner.get(portfolio.owner) ?? null;
    }
    return expanded;
  });
}
