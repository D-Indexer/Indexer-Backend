import type { Pool } from 'pg';
import pool from '../db/client';
import type { NftMetadata, Portfolio } from '../types';
import { assertIndexedLedger } from './ledgerRange';

type PortfolioRow = {
  owner: string;
  template_id: string; // BIGINT comes back as a string
  ipfs_cid: string | null;
  minted_at: Date;
  updated_at: Date;
};

// Exported so query-plan regression tests can EXPLAIN exactly the production SQL.
export const GET_PORTFOLIO_SQL =
  'SELECT owner, template_id, ipfs_cid, minted_at, updated_at FROM portfolios WHERE owner = $1';

/** Portfolio state as of the end of ledger $2. */
const PORTFOLIO_AT_LEDGER_SQL = `
  SELECT v.owner, v.template_id, v.ipfs_cid, COALESCE(p.minted_at, v.at) AS minted_at, v.at AS updated_at
    FROM portfolio_versions v
    LEFT JOIN portfolios p ON p.owner = v.owner
   WHERE v.owner = $1
     AND v.from_ledger <= $2
     AND (v.to_ledger IS NULL OR v.to_ledger > $2)
   ORDER BY v.version DESC
   LIMIT 1`;

function mapPortfolio(row: PortfolioRow): Portfolio {
  return {
    owner: row.owner,
    templateId: Number(row.template_id),
    ipfsCid: row.ipfs_cid,
    mintedAt: row.minted_at,
    updatedAt: row.updated_at,
  };
}

export interface PortfolioService {
  getPortfolio(owner: string, atLedger?: number): Promise<Portfolio | null>;
}

export function createPortfolioService({ db }: { db: Pick<Pool, 'query'> }): PortfolioService {
  return {
    async getPortfolio(owner, atLedger) {
      if (atLedger !== undefined) await assertIndexedLedger(db, atLedger);
      const { rows } =
        atLedger === undefined
          ? await db.query<PortfolioRow>(GET_PORTFOLIO_SQL, [owner])
          : await db.query<PortfolioRow>(PORTFOLIO_AT_LEDGER_SQL, [owner, atLedger]);
      return rows[0] ? mapPortfolio(rows[0]) : null;
    },
  };
}

/**
 * ERC-721-style metadata document for a minted portfolio. The token id is the
 * owner address (the contract keys portfolios by owner).
 */
export function portfolioMetadata(portfolio: Portfolio, imageUrl: string | null): NftMetadata {
  return {
    name: `D-Indexer Portfolio #${portfolio.owner}`,
    description: `Portfolio NFT owned by ${portfolio.owner}, built from template ${portfolio.templateId}.`,
    ...(imageUrl === null ? {} : { image: imageUrl }),
    attributes: [
      { trait_type: 'Owner', value: portfolio.owner },
      { trait_type: 'Template', value: portfolio.templateId },
      ...(portfolio.ipfsCid === null ? [] : [{ trait_type: 'IPFS CID', value: portfolio.ipfsCid }]),
      { trait_type: 'Minted At', value: portfolio.mintedAt.toISOString() },
      { trait_type: 'Metadata Version', value: 1 },
    ],
  };
}

/** Service on the process-wide pool, for callers outside the composition root. */
export const { getPortfolio } = createPortfolioService({ db: pool });
export type NftAttribute = { trait_type: string; value: string | number | boolean };

export type PublicNftMetadata = {
  name: string;
  description: string;
  image: string;
  image_ipfs?: string;
  external_url?: string;
  attributes: NftAttribute[];
};

/** Builds Soroban/SEP-compatible NFT metadata from a portfolio row. */
export function buildNftMetadata(portfolio: Portfolio, folderName?: string | null): PublicNftMetadata {
  const cid = portfolio.ipfsCid ?? null;
  const gateway = getEnv().IPFS_GATEWAY_URL.replace(/\/+$/, '');
  const metadata: PublicNftMetadata = {
    name: folderName ? `${folderName} #${portfolio.tokenId}` : `Portfolio #${portfolio.tokenId}`,
    description: folderName
      ? `Portfolio NFT for ${folderName} owned by ${portfolio.owner}.`
      : `Portfolio NFT owned by ${portfolio.owner}.`,
    image: cid ? `${gateway}/${cid}` : '',
    attributes: [
      { trait_type: 'template_id', value: portfolio.templateId },
      { trait_type: 'owner', value: portfolio.owner },
    ],
  };
  if (cid) metadata.image_ipfs = `ipfs://${cid}`;
  if (folderName) metadata.external_url = `${getEnv().API_PUBLIC_URL.replace(/\/+$/, '')}/folders/${encodeURIComponent(folderName)}`;
  return metadata;
}

export async function getPortfolio(owner: string): Promise<Portfolio | null> {
  const { rows } = await pool.query<PortfolioRow>(
    'SELECT token_id, owner, template_id, ipfs_cid, minted_at, updated_at FROM portfolios WHERE owner = $1',
    [owner]
  );
  const row = rows[0];
  return row ? mapPortfolio(row) : null;
}
