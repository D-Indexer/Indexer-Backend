/** Postgres-backed tests of every event handler, driven through `processPage`. */
import type { Pool } from 'pg';
import { resetEnvCacheForTests } from '../config/env';
import type { GetEventsResult, RawEvent } from '../indexer/rpc';
import { processPage } from '../indexer/stellar';
import { addr, ADMIN, makeEvent, OWNER, RECIPIENT, str, TESTNET_CONTRACT, u32 } from './eventFixtures';
import { createWorkerPool, describeDb, setupWorkerSchema, teardownWorkerSchema } from './testUtils';

const OTHER_CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';
const CID_A = 'bafkreifwfa7v77kn2om36djjtqiwqykldpady3ytsfbqkqgcrfilhjqtnu';
const CID_B = 'QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o';
const NETWORK = 'Test SDF Network ; September 2015';

const TABLES = [
  'contract_events',
  'folders',
  'folder_versions',
  'folder_name_history',
  'templates',
  'template_versions',
  'portfolios',
  'portfolio_versions',
  'ownership_history',
  'admins',
  'admin_changes',
  'outbox',
  'indexer_state',
];
const READ_MODEL = TABLES.filter((table) => !['contract_events', 'outbox', 'indexer_state'].includes(table));

const page = (events: RawEvent[], cursor = 'cursor'): GetEventsResult => ({
  events,
  cursor,
  latestLedger: 200_000,
  oldestLedger: 1,
});

const claim = (owner = OWNER, name = 'mine.folder') => makeEvent('folder_cl', [addr(owner), str(name)]);
const mint = (owner = OWNER, cid = CID_A) => makeEvent('port_mint', [addr(owner), u32(1), str(cid)]);

interface TopicCase {
  topic: string;
  /** Events that create the row the topic updates. */
  parents: () => RawEvent[];
  event: () => RawEvent;
  /** Query and row that show the event's effect. */
  sql: string;
  row: Record<string, unknown>;
  /** What the event is without its parents. */
  alone: 'applied' | 'orphaned';
}

const CASES: TopicCase[] = [
  {
    topic: 'init',
    parents: () => [],
    event: () => makeEvent('init', [addr(ADMIN)]),
    sql: `SELECT a.address, a.added_by, c.action FROM admins a JOIN admin_changes c ON c.target = a.address`,
    row: { address: ADMIN, added_by: null, action: 'init' },
    alone: 'applied',
  },
  {
    topic: 'adm_add',
    parents: () => [],
    event: () => makeEvent('adm_add', [addr(ADMIN), addr(OWNER)]),
    sql: `SELECT a.address, a.added_by, c.action FROM admins a JOIN admin_changes c ON c.target = a.address`,
    row: { address: OWNER, added_by: ADMIN, action: 'add' },
    alone: 'applied',
  },
  {
    topic: 'adm_rm',
    parents: () => [makeEvent('adm_add', [addr(ADMIN), addr(OWNER)])],
    event: () => makeEvent('adm_rm', [addr(ADMIN), addr(OWNER)]),
    sql: `SELECT address, removed_at IS NOT NULL AS removed FROM admins`,
    row: { address: OWNER, removed: true },
    alone: 'orphaned',
  },
  {
    topic: 'folder_cl',
    parents: () => [],
    event: () => claim(),
    sql: `SELECT f.owner, f.name, f.network, f.contract_id, v.to_ledger
            FROM folders f JOIN folder_versions v USING (owner)`,
    row: {
      owner: OWNER,
      name: 'mine.folder',
      network: NETWORK,
      contract_id: TESTNET_CONTRACT,
      to_ledger: null,
    },
    alone: 'applied',
  },
  {
    topic: 'tmpl_reg',
    parents: () => [],
    event: () => makeEvent('tmpl_reg', [u32(7), str('ipfs://template')]),
    sql: `SELECT t.id, t.metadata_uri, v.version FROM templates t JOIN template_versions v USING (id)`,
    row: { id: '7', metadata_uri: 'ipfs://template', version: 1 },
    alone: 'applied',
  },
  {
    topic: 'tmpl_set',
    parents: () => [claim(), mint()],
    event: () => makeEvent('tmpl_set', [addr(OWNER), u32(3)]),
    sql: `SELECT f.template_id AS folder, p.template_id AS portfolio FROM folders f JOIN portfolios p USING (owner)`,
    row: { folder: '3', portfolio: '3' },
    alone: 'orphaned',
  },
  {
    topic: 'port_mint',
    parents: () => [],
    event: () => mint(),
    sql: `SELECT p.owner, p.template_id, p.ipfs_cid, p.cid_valid, v.version
            FROM portfolios p JOIN portfolio_versions v USING (owner)`,
    row: { owner: OWNER, template_id: '1', ipfs_cid: CID_A, cid_valid: true, version: 1 },
    alone: 'applied',
  },
  {
    topic: 'port_upd',
    parents: () => [mint()],
    event: () => makeEvent('port_upd', [addr(OWNER), str('not a cid')]),
    sql: `SELECT p.ipfs_cid, p.ipfs_cid_raw, p.cid_valid, MAX(v.version) AS version
            FROM portfolios p JOIN portfolio_versions v USING (owner) GROUP BY p.owner`,
    row: { ipfs_cid: null, ipfs_cid_raw: 'not a cid', cid_valid: false, version: 2 },
    alone: 'orphaned',
  },
  {
    topic: 'port_xfer',
    parents: () => [mint()],
    event: () => makeEvent('port_xfer', [u32(5), addr(OWNER), addr(RECIPIENT)]),
    sql: `SELECT p.owner, p.ipfs_cid, h.portfolio_id, h.from_owner, h.to_owner
            FROM portfolios p CROSS JOIN ownership_history h`,
    row: { owner: RECIPIENT, ipfs_cid: CID_A, portfolio_id: '5', from_owner: OWNER, to_owner: RECIPIENT },
    alone: 'orphaned',
  },
];

// Applying the schema takes longer than Jest's default 5 s on a loaded machine.
jest.setTimeout(60_000);

describeDb('event handlers against Postgres', () => {
  let pool: Pool;

  beforeAll(async () => {
    process.env['PORTFOLIO_TRANSFERS_ENABLED'] = 'true';
    resetEnvCacheForTests();
    await setupWorkerSchema();
    pool = createWorkerPool();
  });

  beforeEach(async () => {
    await pool.query(`TRUNCATE ${TABLES.join(', ')}`);
  });

  afterAll(async () => {
    delete process.env['PORTFOLIO_TRANSFERS_ENABLED'];
    resetEnvCacheForTests();
    await pool.end();
    await teardownWorkerSchema();
  });

  const run = (events: RawEvent[], contract = TESTNET_CONTRACT) =>
    processPage(pool, contract, page(events), { network: NETWORK });

  async function statusOf(event: RawEvent): Promise<string | undefined> {
    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM contract_events WHERE id = $1',
      [event.id]
    );
    return rows[0]?.status;
  }

  async function readModel(): Promise<Record<string, unknown[]>> {
    const model: Record<string, unknown[]> = {};
    for (const table of READ_MODEL) {
      model[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY 1`)).rows;
    }
    return model;
  }

  describe.each(CASES)('$topic', ({ parents, event: build, sql, row, alone }) => {
    it('is applied and recorded as applied', async () => {
      await run(parents());
      const event = build();

      await expect(run([event])).resolves.toMatchObject({ applied: 1, orphaned: 0, rejected: 0 });

      expect((await pool.query(sql)).rows).toEqual([row]);
      await expect(statusOf(event)).resolves.toBe('applied');
    });

    it('is a no-op when replayed', async () => {
      const events = [...parents(), build()];
      await run(events);
      const before = await readModel();

      await expect(run(events)).resolves.toMatchObject({ applied: 0, duplicates: events.length });

      expect(await readModel()).toEqual(before);
    });

    it(`is ${alone} without a parent row`, async () => {
      const event = build();

      await expect(run([event])).resolves.toMatchObject({ [alone]: 1, rejected: 0 });
      await expect(statusOf(event)).resolves.toBe(alone);
    });
  });

  it('applies an orphaned update once its portfolio is minted later', async () => {
    const minted = mint();
    // Same owner, but the RPC event id is newer than the mint that arrives after it.
    const update = makeEvent('port_upd', [addr(OWNER), str(CID_B)]);

    await run([update]);
    await expect(statusOf(update)).resolves.toBe('orphaned');

    await run([minted]);
    await expect(statusOf(update)).resolves.toBe('applied');
    const { rows } = await pool.query('SELECT ipfs_cid_raw FROM portfolios');
    expect(rows).toEqual([{ ipfs_cid_raw: CID_B }]);
  });

  it('leaves an orphan alone when the parent event already carries newer state', async () => {
    const stale = makeEvent('port_upd', [addr(OWNER), str(CID_B)]);
    const minted = mint();

    await run([stale, minted]);

    await expect(statusOf(stale)).resolves.toBe('orphaned');
    const { rows } = await pool.query('SELECT ipfs_cid FROM portfolios');
    expect(rows).toEqual([{ ipfs_cid: CID_A }]);
  });

  it('keeps ledger, event id and contract apart for two contracts processed concurrently', async () => {
    const eventsFor = (contractId: string, owner: string, name: string, firstLedger: number) =>
      Array.from({ length: 20 }, (_, i) => {
        const at = { contractId, ledger: firstLedger + i };
        if (i === 0) return makeEvent('folder_cl', [addr(owner), str(name)], at);
        return makeEvent('tmpl_set', [addr(owner), u32(i)], at);
      });
    const first = eventsFor(TESTNET_CONTRACT, OWNER, 'first.folder', 1_000);
    const second = eventsFor(OTHER_CONTRACT, RECIPIENT, 'second.folder', 50_000);

    const results = await Promise.all([run(first), run(second, OTHER_CONTRACT)]);
    expect(results).toEqual([
      expect.objectContaining({ applied: 20, orphaned: 0, rejected: 0 }),
      expect.objectContaining({ applied: 20, orphaned: 0, rejected: 0 }),
    ]);

    for (const [contractId, owner, events] of [
      [TESTNET_CONTRACT, OWNER, first],
      [OTHER_CONTRACT, RECIPIENT, second],
    ] as const) {
      const folder = await pool.query(
        'SELECT contract_id, template_id, last_event_id FROM folders WHERE owner = $1',
        [owner]
      );
      expect(folder.rows).toEqual([
        { contract_id: contractId, template_id: '19', last_event_id: events[19]?.id },
      ]);

      // One version per ledger, each closed by the next: no ledger leaked from the other page.
      const versions = await pool.query(
        'SELECT from_ledger, to_ledger FROM folder_versions WHERE owner = $1 ORDER BY from_ledger',
        [owner]
      );
      expect(versions.rows).toEqual(
        events.map((event, i) => ({ from_ledger: event.ledger, to_ledger: events[i + 1]?.ledger ?? null }))
      );
    }
  });
});
