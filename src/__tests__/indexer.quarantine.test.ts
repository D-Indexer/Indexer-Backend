import type { PoolClient } from 'pg';
import {
  assertRejectionRate,
  classifyDbError,
  isDeterministicDbError,
  processPage,
  RejectionRateError,
  type Db,
} from '../indexer/stellar';
import * as decodeModule from '../indexer/decode';
import * as handlersModule from '../indexer/handlers';
import type { GetEventsResult, RawEvent } from '../indexer/rpc';

function makeEvent(id: string, ledger: number): RawEvent {
  return {
    id,
    ledger,
    ledgerClosedAt: '2026-01-01T00:00:00Z',
    txHash: `tx_${id}`,
    contractId: 'C_TEST_CONTRACT',
    topic: ['mock_topic'],
    value: 'mock_value',
  };
}

function createMockDb() {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  let committed = false;
  let rolledBack = false;

  const client = {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      const normalized = sql.trim();
      queries.push({ sql: normalized, params });

      if (normalized === 'COMMIT') committed = true;
      if (normalized === 'ROLLBACK') rolledBack = true;

      if (normalized.startsWith('SELECT value FROM indexer_state')) {
        return { rows: [{ value: '1' }], rowCount: 1 };
      }
      if (normalized.startsWith('INSERT INTO contract_events')) {
        return { rows: [{ id: params?.[0] }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    }),
    release: jest.fn(),
  } as unknown as PoolClient;

  const db: Db = {
    connect: jest.fn(async () => client),
    query: client.query,
  };

  return {
    db,
    client,
    queries,
    isCommitted: () => committed,
    isRolledBack: () => rolledBack,
  };
}

describe('indexer per-event SAVEPOINT quarantine & circuit breaker (#354)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('classifies deterministic vs transient vs fatal DB errors', () => {
    expect(isDeterministicDbError({ code: '23505' })).toBe(true);
    expect(isDeterministicDbError({ code: '22P02' })).toBe(true);
    expect(classifyDbError({ code: '40001' })).toBe('transient');
    expect(classifyDbError({ code: '42P01' })).toBe('fatal');
  });

  it('quarantines a single event with deterministic DB error via SAVEPOINT event_<idx> while committing valid events', async () => {
    const mock = createMockDb();

    jest.spyOn(decodeModule, 'decodeTopic').mockReturnValue('folder_cl');
    jest.spyOn(decodeModule, 'decodeEvent').mockImplementation((ev) => ({
      topic: 'folder_cl',
      owner: `G_OWNER_${ev.id}`,
      folderName: `folder_${ev.id}`,
      ledger: ev.ledger,
      eventId: ev.id,
    }) as unknown as decodeModule.DecodedEvent);

    jest.spyOn(handlersModule, 'applyEvent').mockImplementation(async (_client, decoded) => {
      if ('owner' in decoded && decoded.owner === 'G_OWNER_0000000100-1') {
        const err = new Error('value too long for type character varying(64)') as Error & { code: string };
        err.code = '22001';
        throw err;
      }
    });

    const page: GetEventsResult = {
      cursor: '0000000429496729600-0',
      latestLedger: 100,
      events: [
        makeEvent('0000000100-0', 100),
        makeEvent('0000000100-1', 100),
        makeEvent('0000000100-2', 100),
      ],
    };

    const result = await processPage(mock.db, 'C_TEST_CONTRACT', page, {
      maxRejectionRate: 0.5,
      minRejectionSample: 1,
    });

    expect(result.applied).toBe(2);
    expect(result.rejected).toBe(1);
    expect(mock.isCommitted()).toBe(true);
    expect(mock.isRolledBack()).toBe(false);

    // Verify per-event savepoints and rollback of only event_1
    const sqls = mock.queries.map((q) => q.sql);
    expect(sqls).toContain('SAVEPOINT event_0');
    expect(sqls).toContain('RELEASE SAVEPOINT event_0');
    expect(sqls).toContain('SAVEPOINT event_1');
    expect(sqls).toContain('ROLLBACK TO SAVEPOINT event_1');
    expect(sqls).toContain('RELEASE SAVEPOINT event_1');
    expect(sqls).toContain('SAVEPOINT event_2');
    expect(sqls).toContain('RELEASE SAVEPOINT event_2');

    // Verify rejected event recorded SQLSTATE + error message
    const rejectUpdate = mock.queries.find((q) => q.sql.includes("SET status = 'rejected'"));
    expect(rejectUpdate).toBeDefined();
    expect(String(rejectUpdate?.params?.[1])).toContain('[22001]');
  });

  it('halts and rolls back the page without advancing cursor when rejection-rate circuit breaker trips', async () => {
    const mock = createMockDb();

    jest.spyOn(decodeModule, 'decodeTopic').mockReturnValue('folder_cl');
    jest.spyOn(decodeModule, 'decodeEvent').mockImplementation((ev) => ({
      topic: 'folder_cl',
      owner: `G_OWNER_${ev.id}`,
      folderName: `folder_${ev.id}`,
      ledger: ev.ledger,
      eventId: ev.id,
    }) as unknown as decodeModule.DecodedEvent);

    jest.spyOn(handlersModule, 'applyEvent').mockImplementation(async () => {
      const err = new Error('null value in column violates not-null constraint') as Error & { code: string };
      err.code = '23502';
      throw err;
    });

    const page: GetEventsResult = {
      cursor: '0000000429496729600-0',
      latestLedger: 100,
      events: [makeEvent('0000000100-0', 100), makeEvent('0000000100-1', 100)],
    };

    await expect(
      processPage(mock.db, 'C_TEST_CONTRACT', page, {
        maxRejectionRate: 0.5,
        minRejectionSample: 1,
      })
    ).rejects.toThrow(RejectionRateError);

    expect(mock.isCommitted()).toBe(false);
    expect(mock.isRolledBack()).toBe(true);
    // Cursor must not have been written
    const cursorWrite = mock.queries.find(
      (q) => q.sql.includes('INSERT INTO indexer_state') && q.params?.[0] === 'cursor'
    );
    expect(cursorWrite).toBeUndefined();
  });

  it('does not quarantine transient DB errors and rolls back the page for retry', async () => {
    const mock = createMockDb();

    jest.spyOn(decodeModule, 'decodeTopic').mockReturnValue('folder_cl');
    jest.spyOn(decodeModule, 'decodeEvent').mockImplementation((ev) => ({
      topic: 'folder_cl',
      owner: `G_OWNER_${ev.id}`,
      folderName: `folder_${ev.id}`,
      ledger: ev.ledger,
      eventId: ev.id,
    }) as unknown as decodeModule.DecodedEvent);

    jest.spyOn(handlersModule, 'applyEvent').mockImplementation(async () => {
      const err = new Error('could not serialize access') as Error & { code: string };
      err.code = '40001';
      throw err;
    });

    const page: GetEventsResult = {
      cursor: '0000000429496729600-0',
      latestLedger: 100,
      events: [makeEvent('0000000100-0', 100)],
    };

    await expect(processPage(mock.db, 'C_TEST_CONTRACT', page)).rejects.toThrow(/could not serialize/);
    expect(mock.isCommitted()).toBe(false);
    expect(mock.isRolledBack()).toBe(true);
  });

  it('assertRejectionRate respects maxRejectionRate and minRejectionSample', () => {
    expect(() =>
      assertRejectionRate({ applied: 2, ignored: 0, rejected: 1, duplicates: 0, orphaned: 0 }, {
        maxRejectionRate: 0.5,
        minRejectionSample: 1,
      })
    ).not.toThrow();

    expect(() =>
      assertRejectionRate({ applied: 1, ignored: 0, rejected: 2, duplicates: 0, orphaned: 0 }, {
        maxRejectionRate: 0.5,
        minRejectionSample: 1,
      })
    ).toThrow(RejectionRateError);
  });
});
