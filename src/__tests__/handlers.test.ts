import { applyEvent } from '../indexer/handlers';
import type { Queryable } from '../indexer/handlers';

function queryRecorder() {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push(params === undefined ? { sql } : { sql, params });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as Queryable;
  return { db, calls };
}

describe('portfolio CID persistence', () => {
  it('binds the canonical CID, raw CID and validity separately on mint', async () => {
    const { db, calls } = queryRecorder();
    await applyEvent(
      db,
      { topic: 'port_mint', owner: 'GOWNER', templateId: 7, ipfsCid: 'QmPChd2hVbrJ6bfo3WBcTW4iZnpHm8TEzWkLHmLpXhF68A' },
      new Date('2026-12-22T00:00:00Z'),
      { eventId: '100-1', ledger: 100 }
    );

    const portfolioInsert = calls.find((call) => call.sql.includes('INSERT INTO portfolios'));
    expect(portfolioInsert?.params).toEqual([
      'GOWNER', 7, expect.any(String), 'QmPChd2hVbrJ6bfo3WBcTW4iZnpHm8TEzWkLHmLpXhF68A', true,
      new Date('2026-12-22T00:00:00Z'), '100-1',
    ]);
    const versionInsert = calls.find((call) => call.sql.includes('INSERT INTO portfolio_versions'));
    expect(versionInsert?.sql).toContain('ipfs_cid_raw');
    expect(versionInsert?.params?.[2]).toBe('QmPChd2hVbrJ6bfo3WBcTW4iZnpHm8TEzWkLHmLpXhF68A');
    expect(versionInsert?.params?.[3]).toBe(true);
  });

  it('accepts a CIDv1 input, storing it valid with its own canonical form', async () => {
    const v1Cid = 'bafkreiawx7sm3kdp2wkmb6nocl5nvhjzxcrqpzkkxfvqaxtjgrx3x4nowa';
    const { db, calls } = queryRecorder();
    await applyEvent(
      db,
      { topic: 'port_mint', owner: 'GOWNER', templateId: 7, ipfsCid: v1Cid },
      new Date('2026-12-22T00:00:00Z'),
      { eventId: '100-3', ledger: 100 }
    );
    const portfolioInsert = calls.find((call) => call.sql.includes('INSERT INTO portfolios'));
    // A CIDv1 string is already in canonical form, so the raw and normalised
    // values coincide, and the event is still recorded as valid.
    expect(portfolioInsert?.params?.[2]).toBe(v1Cid);
    expect(portfolioInsert?.params?.[3]).toBe(v1Cid);
    expect(portfolioInsert?.params?.[4]).toBe(true);
  });

  it('retains invalid on-chain strings while marking them invalid', async () => {
    const { db, calls } = queryRecorder();
    await applyEvent(
      db,
      { topic: 'port_mint', owner: 'GOWNER', templateId: 7, ipfsCid: 'not-a-cid' },
      new Date('2026-12-22T00:00:00Z'),
      { eventId: '100-2', ledger: 100 }
    );
    const portfolioInsert = calls.find((call) => call.sql.includes('INSERT INTO portfolios'));
    expect(portfolioInsert?.params?.slice(2, 5)).toEqual([null, 'not-a-cid', false]);
  });
});
