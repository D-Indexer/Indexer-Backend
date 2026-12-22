import {
  buildLedgerKey,
  buildLedgerKeys,
  chunk,
  computeArchivalStatus,
  findExpiringEntries,
  prioritiseEntities,
  refreshTtls,
  DEFAULT_TTL_CONFIG,
  type TrackedEntity,
} from '../indexer/ttl';

const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

describe('buildLedgerKey', () => {
  it('produces a stable base64 ledger key for a folder', () => {
    const key = buildLedgerKey(CONTRACT_ID, 'folder', 'folder-1');
    expect(typeof key).toBe('string');
    expect(key.length).toBeGreaterThan(0);
    // Deterministic.
    expect(buildLedgerKey(CONTRACT_ID, 'folder', 'folder-1')).toBe(key);
  });

  it('produces distinct keys per kind and id', () => {
    const a = buildLedgerKey(CONTRACT_ID, 'folder', 'x');
    const b = buildLedgerKey(CONTRACT_ID, 'template', 'x');
    const c = buildLedgerKey(CONTRACT_ID, 'folder', 'y');
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it('rejects invalid contract ids and empty ids', () => {
    expect(() => buildLedgerKey('not-a-contract', 'folder', 'x')).toThrow();
    expect(() => buildLedgerKey(CONTRACT_ID, 'folder', '')).toThrow();
  });
});

describe('buildLedgerKeys', () => {
  it('preserves order', () => {
    const entities: TrackedEntity[] = [
      { kind: 'folder', id: 'a' },
      { kind: 'portfolio', id: 'b' },
    ];
    const keyed = buildLedgerKeys(CONTRACT_ID, entities);
    expect(keyed.map((k) => k.entity.id)).toEqual(['a', 'b']);
  });
});

describe('chunk', () => {
  it('splits into batches', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
  it('rejects non-positive batch size', () => {
    expect(() => chunk([1], 0)).toThrow();
  });
});

describe('prioritiseEntities', () => {
  it('orders by last active ledger descending', () => {
    const sorted = prioritiseEntities([
      { kind: 'portfolio', id: 'p', lastActiveLedger: 5 },
      { kind: 'folder', id: 'f', lastActiveLedger: 10 },
      { kind: 'template', id: 't', lastActiveLedger: 7 },
    ]);
    expect(sorted.map((e) => e.id)).toEqual(['f', 't', 'p']);
  });
});

describe('computeArchivalStatus', () => {
  it('marks archived when current >= liveUntil', () => {
    expect(computeArchivalStatus(100, 100).archived).toBe(true);
    expect(computeArchivalStatus(100, 101).archived).toBe(true);
    expect(computeArchivalStatus(100, 99).archived).toBe(false);
  });
  it('treats missing entries as archived', () => {
    expect(computeArchivalStatus(null, 1)).toEqual({
      liveUntilLedger: null,
      archived: true,
    });
  });
});

describe('findExpiringEntries', () => {
  it('includes archived and soon-to-expire entries', () => {
    const results = [
      { kind: 'folder' as const, id: 'a', ledgerKey: 'k', liveUntilLedger: 105, archived: false },
      { kind: 'folder' as const, id: 'b', ledgerKey: 'k', liveUntilLedger: 1000, archived: false },
      { kind: 'folder' as const, id: 'c', ledgerKey: 'k', liveUntilLedger: 90, archived: true },
    ];
    const expiring = findExpiringEntries(results, 100, 10);
    expect(expiring.map((e) => e.id)).toEqual(['c', 'a']);
  });
});

describe('refreshTtls', () => {
  it('respects batch size and max batches', async () => {
    const entities: TrackedEntity[] = Array.from({ length: 5 }, (_, i) => ({
      kind: 'folder',
      id: `f${i}`,
      lastActiveLedger: i,
    }));
    const fetchLedgerEntries = jest.fn(async (keys: string[]) => {
      const map = new Map<string, { liveUntilLedger: number | null }>();
      for (const k of keys) map.set(k, { liveUntilLedger: 200 });
      return map;
    });

    const summary = await refreshTtls({
      contractId: CONTRACT_ID,
      entities,
      currentLedger: 100,
      fetchLedgerEntries,
      config: { batchSize: 2, maxBatches: 2, minDelayMs: 0 },
      sleepFn: async () => {},
    });

    expect(summary.batchesFetched).toBe(2);
    expect(summary.results).toHaveLength(4);
    expect(summary.skipped).toBe(1);
    expect(fetchLedgerEntries).toHaveBeenCalledTimes(2);
    expect(fetchLedgerEntries.mock.calls[0]?.[0]).toHaveLength(2);
  });

  it('persists results and computes archival status', async () => {
    const persist = jest.fn();
    const fetchLedgerEntries = async (keys: string[]) => {
      const map = new Map<string, { liveUntilLedger: number | null }>();
      for (const k of keys) map.set(k, { liveUntilLedger: 50 });
      return map;
    };
    const summary = await refreshTtls({
      contractId: CONTRACT_ID,
      entities: [{ kind: 'folder', id: 'f' }],
      currentLedger: 100,
      fetchLedgerEntries,
      persist,
      config: { ...DEFAULT_TTL_CONFIG, minDelayMs: 0 },
      sleepFn: async () => {},
    });
    expect(summary.results[0]?.archived).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });
});
