import type { Pool } from 'pg';
import { Portfolio } from '../types';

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

export const GET_PORTFOLIO_CARD_SQL =
  'SELECT owner, template_id, ipfs_cid, minted_at, updated_at, version FROM portfolio_cards WHERE owner = $1';

export const LIST_PORTFOLIO_CARDS_SQL =
  'SELECT owner, template_id, ipfs_cid, minted_at, updated_at, version FROM portfolio_cards ORDER BY owner LIMIT $1 OFFSET $2';

export const REBUILD_PORTFOLIO_CARDS_SQL = `
INSERT INTO portfolio_cards (owner, template_id, ipfs_cid, minted_at, updated_at, version)
SELECT p.owner, p.template_id, p.ipfs_cid, p.minted_at, p.updated_at, COALESCE(v.version, 0)
FROM portfolios p
LEFT JOIN portfolio_versions v ON v.owner = p.owner
ON CONFLICT (owner) DO UPDATE SET
  template_id = EXCLUDED.template_id,
  ipfs_cid = EXCLUDED.ipfs_cid,
  minted_at = EXCLUDED.minted_at,
  updated_at = EXCLUDED.updated_at,
  version = EXCLUDED.version
`;

type PortfolioCardRow = PortfolioRow & { version: string | number };

export type PortfolioCard = Portfolio & { version: number };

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

function mapPortfolioCard(row: PortfolioCardRow): PortfolioCard {
  return {
    ...mapPortfolio(row),
    version: Number(row.version),
  };
}

export function portfolioCardEtag(card: PortfolioCard): string {
  return `"portfolio-${card.owner}-v${card.version}"`;
}

export async function getPortfolio(owner: string): Promise<Portfolio | null> {
  const { rows } = await pool.query<PortfolioCardRow>(GET_PORTFOLIO_CARD_SQL, [owner]);
  const row = rows[0];
  return row ? mapPortfolioCard(row) : null;
}

export async function getPortfolioCard(owner: string): Promise<PortfolioCard | null> {
  const { rows } = await pool.query<PortfolioCardRow>(GET_PORTFOLIO_CARD_SQL, [owner]);
  const row = rows[0];
  return row ? mapPortfolioCard(row) : null;
}

export async function listPortfolioCards(
  limit?: number,
  offset = 0
): Promise<PortfolioCard[]> {
  const { rows } = await pool.query<PortfolioCardRow>(LIST_PORTFOLIO_CARDS_SQL, [
    normaliseLimit(limit),
    Math.max(0, Math.floor(offset)),
  ]);
  return rows.map(mapPortfolioCard);
}

export async function rebuildPortfolioCards(): Promise<number> {
  const result = await pool.query(REBUILD_PORTFOLIO_CARDS_SQL);
  return result.rowCount ?? 0;
}
