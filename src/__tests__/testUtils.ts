import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Client, Pool, type PoolClient } from 'pg';

export function mockResponse(): Response {
  const res = new EventEmitter() as unknown as Response;
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res;
}

export async function invokeHandler(
  handler: RequestHandler,
  req: Partial<Request>,
  res: Response = mockResponse()
): Promise<{ res: Response; next: jest.MockedFunction<NextFunction> }> {
  const next = jest.fn() as jest.MockedFunction<NextFunction>;
  const request = Object.assign({ query: {}, header: () => undefined }, req) as unknown as Request;

  // Like Express 5: a rejected handler promise goes to next().
  await Promise.resolve(handler(request, res, next)).catch(next);

  await new Promise(process.nextTick);

  return { res, next };
}

/**
 * Poll until `predicate` returns true. Jest has no `expect.poll`, and polling a
 * condition is both faster and less flaky than sleeping for a fixed time.
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  { timeoutMs = 5_000, intervalMs = 20 }: { timeoutMs?: number; intervalMs?: number } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`Condition not met within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** `describe` for suites that need Postgres; CI always sets TEST_DATABASE_URL. */
export const describeDb = process.env['TEST_DATABASE_URL'] ? describe : describe.skip;

// ---------------------------------------------------------------------------
// DB-backed test helpers
// ---------------------------------------------------------------------------

const SCHEMA_SQL_PATH = join(__dirname, '..', '..', 'database', 'schema.sql');

/**
 * Returns the shard identifier for the current Jest run, if any.
 * Supports `SHARD_INDEX` (set by CI, e.g. `1` of `4`) and `JEST_SHARD`
 * (e.g. `1/4` or `1`). Returns `null` when not sharded.
 */
export function getShardId(): string | null {
  const raw = process.env.SHARD_INDEX ?? process.env.JEST_SHARD;
  if (!raw) {
    return null;
  }
  const index = raw.split('/')[0]?.trim();
  return index ? index : null;
}

/**
 * Returns the shard- and worker-specific schema name, e.g. `test_s2_w1`.
 * Falls back to `test_w0` when not running under Jest workers, and omits the
 * shard segment when not running sharded. Including both the shard index and
 * the worker id prevents collisions when multiple shards run in parallel
 * against the same database.
 */
export function getWorkerSchemaName(): string {
  const workerId = process.env.JEST_WORKER_ID ?? '0';
  const shardId = getShardId();
  return shardId ? `test_s${shardId}_w${workerId}` : `test_w${workerId}`;
}

/** Never falls back to a default server: the helpers below drop schemas. */
function getDatabaseUrl(): string {
  const url = process.env['TEST_DATABASE_URL'];
  if (!url) throw new Error('TEST_DATABASE_URL is not set; gate the suite with describeDb');
  return url;
}

/**
 * Direct (non-pooled) URL for DDL: schema creation/teardown must not go
 * through a transaction-mode PgBouncer. Falls back to the regular URL.
 */
function getDirectDatabaseUrl(): string {
  return process.env['TEST_DATABASE_DIRECT_URL'] || process.env['DATABASE_DIRECT_URL'] || getDatabaseUrl();
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Creates the worker-specific schema (dropping any existing one) and applies
 * `database/schema.sql` into it. Safe to call multiple times.
 */
export async function setupWorkerSchema(): Promise<string> {
  const schema = getWorkerSchemaName();
  const client = new Client({ connectionString: getDirectDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
    await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
    await client.query(`SET search_path TO ${quoteIdent(schema)}`);
    const schemaSql = readFileSync(SCHEMA_SQL_PATH, 'utf8');
    await client.query(schemaSql);
  } finally {
    await client.end();
  }
  return schema;
}

/**
 * Drops the worker-specific schema. Call from global teardown.
 */
export async function teardownWorkerSchema(): Promise<void> {
  const schema = getWorkerSchemaName();
  const client = new Client({ connectionString: getDirectDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
  } finally {
    await client.end();
  }
}

/**
 * Returns a Pool whose connections run `SET search_path TO <worker schema>`.
 * The caller is responsible for ending the pool.
 */
export function createWorkerPool(extraConfig: Record<string, unknown> = {}): Pool {
  const schema = getWorkerSchemaName();
  const pool = new Pool({
    connectionString: getDatabaseUrl(),
    ...extraConfig,
  });
  // Ensure every new connection uses the shard/worker schema. NOTE: this is a
  // session-level SET, which does not stick behind PgBouncer in transaction
  // mode; the `pgbouncer` CI job sets the schema as a role default instead
  // (ALTER ROLE ... SET search_path), using the same shard/worker-aware schema
  // name. See docs/database-connections.md.
  pool.on('connect', (client: PoolClient) => {
    client.query(`SET search_path TO ${quoteIdent(schema)}`).catch(() => {
      /* surfaced on first real query */
    });
  });
  // Also set search_path via connection options for robustness.
  pool.on('error', () => {
    /* ignore idle client errors in tests */
  });
  return pool;
}

/**
 * Returns a single Client connected with the worker schema on its search_path.
 * The caller is responsible for ending the client.
 */
export async function createWorkerClient(): Promise<Client> {
  const schema = getWorkerSchemaName();
  const client = new Client({ connectionString: getDatabaseUrl() });
  await client.connect();
  await client.query(`SET search_path TO ${quoteIdent(schema)}`);
  return client;
}

/**
 * Truncates all tables in the worker schema. Useful between tests.
 */
export async function truncateWorkerSchema(client: Pool | PoolClient | Client): Promise<void> {
  const schema = getWorkerSchemaName();
  const { rows } = await client.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1`,
    [schema]
  );
  if (rows.length === 0) {
    return;
  }
  const list = rows.map((r) => `${quoteIdent(schema)}.${quoteIdent(r.tablename)}`).join(', ');
  await client.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

// ---------------------------------------------------------------------------
// Query-plan test helpers
// ---------------------------------------------------------------------------

/** Owner of the nth seeded folder: a strkey-shaped address, digits mapped into base32. */
export function seededOwner(n: number): string {
  const digits = String(n).replace(/[0189]/g, (d) => ({ '0': 'W', '1': 'X', '8': 'Y', '9': 'Z' })[d] ?? d);
  return `G${digits.padStart(55, 'A')}`;
}

export interface SeedOptions {
  folders?: number;
  events?: number;
}

/**
 * Seeds large volumes of data into the worker schema using `generate_series`
 * for speed. Intended for query-plan regression tests.
 */
export async function seedLargeVolumes(
  client: Pool | PoolClient | Client,
  { folders = 0, events = 0 }: SeedOptions = {}
): Promise<void> {
  await client.query(
    `INSERT INTO folders (owner, name, template_id, claimed_at, updated_at, last_event_id)
     SELECT 'G' || lpad(translate(g::text, '0189', 'WXYZ'), 55, 'A'), 'folder-' || g, g % 50, NOW() - g * INTERVAL '1 second', NOW(), 'event-' || g
     FROM generate_series(1, $1::int) AS g`,
    [folders]
  );
  await client.query(
    `INSERT INTO contract_events
       (id, ledger, ledger_closed_at, tx_hash, contract_id, topic, topic_xdr, value_xdr, status, toid, event_index)
     SELECT 'event-' || g, g, NOW(), 'tx-' || g, 'contract', 'topic-' || g % 500, '{}', '',
            CASE WHEN g % 1000 = 0 THEN 'rejected' ELSE 'applied' END, g, 0
     FROM generate_series(1, $1::int) AS g`,
    [events]
  );

  // Refresh planner statistics so EXPLAIN reflects the seeded volume.
  await client.query('ANALYZE');
}

export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/**
 * Runs `EXPLAIN (FORMAT JSON)` for the given query and returns the parsed plan.
 */
export async function explainJson(
  client: Pool | PoolClient | Client,
  sql: string,
  params: unknown[] = []
): Promise<PlanNode> {
  const { rows } = await client.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${sql}`,
    params
  );
  const [row] = rows;
  if (!row) throw new Error('EXPLAIN returned no plan');
  return row['QUERY PLAN'][0].Plan;
}
