/**
 * Runs the indexer's DB code against a real Postgres. Skipped unless
 * TEST_DATABASE_URL is set (CI provides one; locally see CONTRIBUTING.md).
 * The database is wiped: point it at a throwaway database.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { migrate } from '../db/migrate';
import type { GetEventsResult } from '../indexer/rpc';
import { processPage, readState } from '../indexer/stellar';
import { addr, ADMIN, makeEvent, OWNER, str, TESTNET_CONTRACT, testnetEvents, u32 } from './eventFixtures';
import { describeDb } from './testUtils';

const url = process.env['TEST_DATABASE_URL'];

const API_ROLE = 'folder_api';
const API_ROLE_PASSWORD = 'folder_api_test_password';
const ROLES_SQL = readFileSync(join(__dirname, '..', '..', 'database', 'roles.sql'), 'utf8');

function page(events = testnetEvents, cursor = 'cursor-1'): GetEventsResult {
  return { events, cursor, latestLedger: 5654239, oldestLedger: 5533280 };
}

// Applying the schema takes longer than Jest's default 5 s on a loaded machine.
jest.setTimeout(60_000);

describeDb('indexer against Postgres', () => {
  let pool: Pool;

  async function expectRejected(sql: string, params: unknown[], pattern: RegExp) {
    await expect(pool.query(sql, params)).rejects.toThrow(pattern);
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url ?? '' });
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(pool);
    // Create the least-privilege roles and grant them access to the schema.
    await pool.query(ROLES_SQL);
    await pool.query(`ALTER ROLE ${API_ROLE} WITH LOGIN PASSWORD '${API_ROLE_PASSWORD}'`);
  });

  beforeEach(async () => {
    await pool.query(
      `TRUNCATE contract_events, folders, folder_versions, folder_name_history, templates, template_versions,
         portfolios, portfolio_versions, ownership_history, admins, admin_changes, outbox, indexer_state`
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  async function count(table: string): Promise<number> {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`);
    return rows[0].n;
  }

  async function expectRejected(sql: string, params: unknown[], pattern: RegExp): Promise<void> {
    await expect(pool.query(sql, params)).rejects.toThrow(pattern);
  }

  it('builds the read model from the real testnet events', async () => {
    await processPage(pool, TESTNET_CONTRACT, page());

    const templates = await pool.query('SELECT id, metadata_uri, creator FROM templates ORDER BY id');
    expect(templates.rows.map((r) => Number(r.id))).toEqual([1, 2, 3]);

    const folder = await pool.query('SELECT * FROM folders WHERE owner = $1', [OWNER]);
    expect(folder.rows[0]).toMatchObject({ name: 'smoke-1794262900.folder', template_id: '1' });

    const portfolio = await pool.query('SELECT * FROM portfolios WHERE owner = $1', [OWNER]);
    expect(portfolio.rows[0]).toMatchObject({
      template_id: '1',
      ipfs_cid: 'bafkreifwfa7v77kn2om36djjtqiwqykldpady3ytsfbqkqgcrfilhjqtnu',
    });
    expect(await count('portfolios')).toBe(2);
    expect(await count('admins')).toBe(1);
    expect((await readState(pool))['cursor']).toBe('cursor-1');
  });

  it('stores the decomposed TOID and orders events by it', async () => {
    await processPage(pool, TESTNET_CONTRACT, page());

    const { rows } = await pool.query(
      'SELECT id, toid, tx_order, op_order, event_index FROM contract_events ORDER BY toid, event_index'
    );
    expect(rows.map((r) => r.id)).toEqual(testnetEvents.map((e) => e.id));
    for (const row of rows) {
      const [toid, eventIndex] = row.id.split('-');
      expect(BigInt(row.toid)).toBe(BigInt(toid));
      expect(row.event_index).toBe(Number(eventIndex));
      expect(row.tx_order).toBe(Number((BigInt(toid) >> 12n) & 0xfffffn));
      expect(row.op_order).toBe(Number(BigInt(toid) & 0xfffn));
    }
  });

  it('is idempotent when the same page is processed twice', async () => {
    await processPage(pool, TESTNET_CONTRACT, page());
    const before = await pool.query('SELECT * FROM portfolios ORDER BY owner');

    const second = await processPage(pool, TESTNET_CONTRACT, page(testnetEvents, 'cursor-2'));

    expect(second).toEqual({ applied: 0, ignored: 0, rejected: 0, duplicates: 10, orphaned: 0 });
    expect(await count('contract_events')).toBe(10);
    expect((await pool.query('SELECT * FROM portfolios ORDER BY owner')).rows).toEqual(before.rows);
    expect((await readState(pool))['cursor']).toBe('cursor-2');
  });

  it('leaves no partial writes and keeps the old cursor when a page fails', async () => {
    await processPage(pool, TESTNET_CONTRACT, page(testnetEvents.slice(0, 1), 'before'));

    // Fail on the portfolio insert, after earlier events in the page were written.
    const failing = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql: string, params?: unknown[]) =>
            sql.includes('INSERT INTO portfolios')
              ? Promise.reject(new Error('connection terminated'))
              : client.query(sql, params),
          release: () => client.release(),
        };
      },
      query: pool.query.bind(pool),
    } as unknown as Pool;

    await expect(
      processPage(failing, TESTNET_CONTRACT, page(testnetEvents.slice(1), 'after'))
    ).rejects.toThrow('connection terminated');

    expect(await count('contract_events')).toBe(1);
    expect(await count('folders')).toBe(0);
    expect((await readState(pool))['cursor']).toBe('before');
  });

  it('keeps admin history across a remove/re-add sequence', async () => {
    const other = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
    const events = [
      makeEvent('init', [addr(ADMIN)], { ledger: 100 }),
      makeEvent('adm_add', [addr(ADMIN), addr(other)], { ledger: 200 }),
      makeEvent('adm_rm', [addr(ADMIN), addr(other)], { ledger: 300 }),
      makeEvent('adm_add', [addr(ADMIN), addr(other)], { ledger: 400 }),
    ];
    await processPage(pool, TESTNET_CONTRACT, page(events, 'admin-cursor'));

    const changes = await pool.query(
      'SELECT ledger, action, actor, target FROM admin_changes ORDER BY ledger'
    );
    expect(changes.rows).toEqual([
      { ledger: 100, action: 'init', actor: null, target: ADMIN },
      { ledger: 200, action: 'add', actor: ADMIN, target: other },
      { ledger: 300, action: 'remove', actor: ADMIN, target: other },
      { ledger: 400, action: 'add', actor: ADMIN, target: other },
    ]);

    const current = await pool.query('SELECT * FROM admins WHERE address = $1', [other]);
    expect(current.rows[0]).toMatchObject({ added_by: ADMIN });
    expect(current.rows[0].added_event_id).toBe(events[3]?.id);

    const at300 = await pool.query(
      "SELECT address FROM admins_at_ledger(300) WHERE action IN ('init', 'add') ORDER BY address"
    );
    expect(at300.rows.map((r) => r.address)).toEqual([ADMIN]);
    const at400 = await pool.query(
      "SELECT address FROM admins_at_ledger(400) WHERE action IN ('init', 'add') ORDER BY address"
    );
    expect(at400.rows.map((r) => r.address)).toEqual([ADMIN, other].sort());
  });

  it('records rejected events and still advances the cursor', async () => {
    const bad = makeEvent('port_mint', [addr(OWNER), str('not-a-u32'), str('cid')]);
    const result = await processPage(pool, TESTNET_CONTRACT, page([bad], 'past-bad'));

    expect(result.rejected).toBe(1);
    const { rows } = await pool.query('SELECT status, error FROM contract_events');
    expect(rows[0]).toMatchObject({ status: 'rejected', error: expect.stringMatching(/template_id/) });
    expect((await readState(pool))['cursor']).toBe('past-bad');
  });

  it('rejects, rather than blocks on, an event that violates a constraint', async () => {
    const other = 'GDWRL5Y2H6N2SD3ZDODU7XST543GZO5AAVGVD3HPK4ZPCCFL4CBKKSWL';
    const first = makeEvent('folder_cl', [addr(OWNER), str('ok.folder')]);
    const clash = makeEvent('folder_cl', [addr(other), str('bad name!')]);
    const after = makeEvent('tmpl_reg', [u32(9), str('ipfs://x')]);

    const result = await processPage(pool, TESTNET_CONTRACT, page([first, clash, after]));

    expect(result).toMatchObject({ applied: 2, rejected: 1 });
    expect(await count('templates')).toBe(1);
  });

  it('stores the full u32 template id range', async () => {
    await processPage(
      pool,
      TESTNET_CONTRACT,
      page([makeEvent('tmpl_reg', [u32(4294967295), str('ipfs://max')])])
    );
    const { rows } = await pool.query('SELECT id FROM templates');
    expect(rows[0].id).toBe('4294967295');
  });

  it('applies tmpl_set to the folder and the minted portfolio', async () => {
    await processPage(pool, TESTNET_CONTRACT, page());
    await processPage(pool, TESTNET_CONTRACT, page([makeEvent('tmpl_set', [addr(OWNER), u32(3)])]));

    const { rows } = await pool.query(
      'SELECT f.template_id AS f, p.template_id AS p FROM folders f JOIN portfolios p USING (owner) WHERE owner = $1',
      [OWNER]
    );
    expect(rows[0]).toEqual({ f: '3', p: '3' });
  });

  it('gives the API role read access to the read model, but no writes', async () => {
    await processPage(pool, TESTNET_CONTRACT, page());
    const api = new Pool({ connectionString: apiRoleUrl(url ?? '') });
    try {
      expect((await api.query('SELECT owner FROM folders')).rows.length).toBeGreaterThan(0);
      await expect(api.query('DELETE FROM folders')).rejects.toThrow(/permission denied/);
      await expect(api.query('DELETE FROM contract_events')).rejects.toThrow(/permission denied/);
    } finally {
      await api.end();
    }
  });

  it('refuses to migrate on top of the legacy schema', async () => {
    await pool.query('ALTER TABLE folders ADD COLUMN cid TEXT');
    await expect(migrate(pool)).rejects.toThrow(/Legacy schema detected/);
    await pool.query('ALTER TABLE folders DROP COLUMN cid');
  });

  describe('domain invariant CHECK constraints', () => {
    const INSERT_FOLDER =
      'INSERT INTO folders (owner, name, template_id, claimed_at, updated_at, last_event_id) ' +
      "VALUES ($1, $2, $3, NOW(), NOW(), 'e')";
    const INSERT_TEMPLATE =
      'INSERT INTO templates (id, metadata_uri, creator, registered_at, last_event_id) ' +
      "VALUES ($1, $2, $3, NOW(), 'e')";

    it('rejects malformed strkeys on address columns', async () => {
      const bad = 'g' + 'A'.repeat(55); // lowercase first char
      await expectRejected(INSERT_FOLDER, [bad, 'ok.folder', 1], /folders_owner_strkey/);
      await expectRejected(
        "INSERT INTO admins (address, added_at, last_event_id) VALUES ($1, NOW(), 'e')",
        ['G' + 'a'.repeat(55)],
        /admins_address_strkey/
      );
    });

    it('rejects template ids above u32', async () => {
      await expectRejected(INSERT_TEMPLATE, ['4294967296', 'ipfs://x', OWNER], /templates_id_u32/);
      await expectRejected(INSERT_FOLDER, [OWNER, 'ok.folder', -1], /folders_template_id_u32/);
    });

    it('rejects empty or malformed folder names', async () => {
      await expectRejected(INSERT_FOLDER, [OWNER, '', 1], /folders_name_length/);
      await expectRejected(INSERT_FOLDER, [OWNER, 'bad name!', 1], /folders_name_charset/);
    });

    it('rejects non-positive ledgers', async () => {
      await expectRejected(
        `INSERT INTO contract_events
           (id, ledger, ledger_closed_at, tx_hash, contract_id, topic, topic_xdr, value_xdr, status)
         VALUES ('e', 0, NOW(), 'tx', $1, 'tmpl_reg', '{}', '', 'applied')`,
        [TESTNET_CONTRACT],
        /contract_events_ledger_positive/
      );
    });

    it('rejects empty metadata_uri', async () => {
      await expectRejected(INSERT_TEMPLATE, [1, '', OWNER], /templates_metadata_uri_nonempty/);
    });

    it('indexes the testnet fixtures with zero rejections', async () => {
      const result = await processPage(pool, TESTNET_CONTRACT, page());
      expect(result.rejected).toBe(0);
      expect(result.applied).toBe(10);
    });
  });

  describe('portfolio_cards projection', () => {
    it('matches the joined view after replay and rebuild', async () => {
      await processPage(pool, TESTNET_CONTRACT, page());
      await pool.query('SELECT rebuild_portfolio_cards()');

      const { rows: cards } = await pool.query(
        'SELECT * FROM portfolio_cards ORDER BY owner'
      );
      const { rows: joined } = await pool.query(
        `SELECT f.owner,
                f.name AS folder_name,
                f.template_id,
                p.ipfs_cid,
                t.metadata_uri,
                t.creator,
                COALESCE(m.visible, true) AS visible
           FROM folders f
           JOIN portfolios p USING (owner)
           LEFT JOIN templates t ON t.id = f.template_id
           LEFT JOIN moderation_state m ON m.owner = f.owner
          ORDER BY f.owner`
      );

      expect(cards.length).toBe(joined.length);
      expect(cards.length).toBeGreaterThan(0);
      for (let i = 0; i < joined.length; i++) {
        expect(cards[i]).toMatchObject(joined[i]);
      }
    });
  });

  describe('abuse-control tables', () => {
    it('creates upload_usage and content_blocklist', async () => {
      const { rows } = await pool.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' " +
          "AND table_name IN ('upload_usage', 'content_blocklist') ORDER BY table_name"
      );
      expect(rows.map((r) => r.table_name)).toEqual(['content_blocklist', 'upload_usage']);
    });

    it('enforces the upload_usage primary key', async () => {
      const day = '2024-01-01';
      await pool.query(
        'INSERT INTO upload_usage (client_hash, day, bytes_uploaded, file_count) VALUES ($1, $2, $3, $4)',
        ['hash-a', day, 10, 1]
      );
      await expectRejected(
        'INSERT INTO upload_usage (client_hash, day, bytes_uploaded, file_count) VALUES ($1, $2, $3, $4)',
        ['hash-a', day, 5, 1],
        /upload_usage_pkey/
      );
    });

    it('enforces the content_blocklist primary key', async () => {
      const sha = 'a'.repeat(64);
      await pool.query('INSERT INTO content_blocklist (content_hash, reason) VALUES ($1, $2)', [
        sha,
        'abuse',
      ]);
      await expectRejected(
        'INSERT INTO content_blocklist (content_hash, reason) VALUES ($1, $2)',
        [sha, 'again'],
        /content_blocklist_pkey/
      );
    });
  });
});
