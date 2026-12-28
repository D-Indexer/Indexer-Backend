import { Pool } from 'pg';
import { rebuildReadModel, rollbackReadModel, validateSchemaName } from '../indexer/rebuild';
import { parseRebuildArgs } from '../indexer/cli';

describe('indexer rebuild CLI & validation (#353)', () => {
  it('validates schema names strictly', () => {
    expect(validateSchemaName('read_model_v2')).toBe('read_model_v2');
    expect(() => validateSchemaName('pg_catalog')).toThrow(/Invalid schema name/);
    expect(() => validateSchemaName('information_schema')).toThrow(/Invalid schema name/);
    expect(() => validateSchemaName('bad-name; DROP TABLE users;')).toThrow(/Invalid schema name/);
    expect(() => validateSchemaName('123invalid')).toThrow(/Invalid schema name/);
  });

  it('parses rebuild and rollback CLI flags', () => {
    expect(parseRebuildArgs(['--into', 'read_model_v2', '--batch-size', '250', '--catch-up-ledgers', '5'])).toEqual({
      mode: 'rebuild',
      targetSchema: 'read_model_v2',
      batchSize: 250,
      catchUpThresholdLedgers: 5,
      rollbackTtlHours: undefined,
      swap: true,
    });

    expect(parseRebuildArgs(['--into', 'staging_rm', '--no-swap', '--rollback-ttl-hours', '48'])).toEqual({
      mode: 'rebuild',
      targetSchema: 'staging_rm',
      batchSize: undefined,
      catchUpThresholdLedgers: undefined,
      rollbackTtlHours: 48,
      swap: false,
    });

    expect(parseRebuildArgs(['--rollback', 'public_prev_20261224000000'])).toEqual({
      mode: 'rollback',
      fromSchema: 'public_prev_20261224000000',
    });

    expect(parseRebuildArgs(['--into', 'a', '--rollback', 'b'])).toBeNull();
    expect(parseRebuildArgs(['--batch-size', '0', '--into', 'a'])).toBeNull();
    expect(parseRebuildArgs([])).toBeNull();
  });
});

const DATABASE_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const describePg = DATABASE_URL ? describe : describe.skip;

describePg('rebuildReadModel & rollbackReadModel (Postgres-backed) (#353)', () => {
  let pool: Pool;
  const suffix = `t_${Date.now()}`;
  const sourceSchema = `src_${suffix}`;
  const targetSchema = `dst_${suffix}`;
  const createdSchemas = new Set<string>([sourceSchema, targetSchema]);

  const minimalSchemaSql = `
    CREATE TABLE IF NOT EXISTS contract_events (
      id TEXT PRIMARY KEY,
      ledger BIGINT NOT NULL,
      ledger_closed_at TIMESTAMPTZ NOT NULL,
      tx_hash TEXT NOT NULL,
      contract_id TEXT NOT NULL,
      topic TEXT NOT NULL DEFAULT '',
      topic_xdr TEXT[] NOT NULL DEFAULT '{}',
      value_xdr TEXT NOT NULL DEFAULT '',
      data JSONB,
      status TEXT NOT NULL DEFAULT 'ignored',
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS indexer_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL });
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA ${sourceSchema}`);
      await client.query(`SET search_path TO ${sourceSchema}`);
      await client.query(minimalSchemaSql);
      await client.query(
        `INSERT INTO ${sourceSchema}.contract_events
           (id, ledger, ledger_closed_at, tx_hash, contract_id, topic, topic_xdr, value_xdr, status)
         VALUES
           ('0000000100-0', 100, '2026-01-01T00:00:00Z', 'tx1', 'C1', '', '{}', '', 'ignored'),
           ('0000000101-0', 101, '2026-01-01T00:00:05Z', 'tx2', 'C1', '', '{}', '', 'ignored')`
      );
      await client.query(
        `INSERT INTO ${sourceSchema}.indexer_state (key, value, version)
         VALUES ('last_ledger', '101', 1)`
      );
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    for (const schema of createdSchemas) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    }
    await pool.end();
  });

  it('replays stored events into target schema, swaps atomically, and rolls back', async () => {
    const phases: string[] = [];
    const result = await rebuildReadModel(pool, {
      sourceSchema,
      targetSchema,
      batchSize: 1,
      catchUpThresholdLedgers: 5,
      rollbackTtlHours: 12,
      schemaSql: minimalSchemaSql,
      onProgress: (p) => phases.push(p.phase),
    });

    expect(result.swapped).toBe(true);
    expect(result.replayed).toBe(2);
    expect(result.lastLedger).toBe(101);
    expect(result.previousSchema).toBeTruthy();
    expect(result.rollbackExpiresAt).toBeTruthy();
    expect(phases).toContain('init');
    expect(phases).toContain('swap');
    expect(phases).toContain('done');

    if (result.previousSchema) {
      createdSchemas.add(result.previousSchema);
    }

    // Verify swapped active schema has replayed rows and rollback metadata
    const { rows: eventRows } = await pool.query(
      `SELECT id FROM ${sourceSchema}.contract_events ORDER BY ledger ASC`
    );
    expect(eventRows.map((r) => r.id)).toEqual(['0000000100-0', '0000000101-0']);

    const { rows: stateRows } = await pool.query<{ key: string; value: string }>(
      `SELECT key, value FROM ${sourceSchema}.indexer_state WHERE key = 'rollback_schema'`
    );
    expect(stateRows[0]?.value).toBe(result.previousSchema);

    // Roll back to previous schema
    const rollback = await rollbackReadModel(pool, {
      fromSchema: result.previousSchema!,
      activeSchema: sourceSchema,
    });
    createdSchemas.add(rollback.archivedSchema);
    expect(rollback.restoredSchema).toBe(sourceSchema);
  });
});
