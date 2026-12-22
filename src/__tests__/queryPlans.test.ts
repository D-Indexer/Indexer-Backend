import type { Pool } from 'pg';
import {
  createWorkerPool,
  describeDb,
  explainJson,
  seededOwner,
  seedLargeVolumes,
  setupWorkerSchema,
  teardownWorkerSchema,
  type PlanNode,
} from './testUtils';

/**
 * Query plan regression tests for hot SQL paths. They apply the real
 * `database/schema.sql` to a scratch schema, seed a realistic volume and check
 * that the planner uses the expected index instead of scanning a large table,
 * so dropping an index or editing a query out of its reach fails here.
 */

interface HotQuery {
  name: string;
  sql: string;
  params: unknown[];
  expectedIndex: RegExp;
}

const OWNER = seededOwner(1234);

const HOT_QUERIES: HotQuery[] = [
  {
    name: 'folder by owner',
    sql: 'SELECT * FROM folders WHERE owner = $1',
    params: [OWNER],
    expectedIndex: /^folders_pkey$/,
  },
  {
    name: 'folder by exact name (folder_cl handler)',
    sql: 'DELETE FROM folders WHERE name = $1 AND owner <> $2',
    params: ['folder-1234', OWNER],
    expectedIndex: /^folders_name_key$/,
  },
  {
    name: 'newest claimed folders',
    sql: 'SELECT * FROM folders ORDER BY claimed_at DESC, owner DESC LIMIT 20',
    params: [],
    expectedIndex: /^idx_folders_claimed_at$/,
  },
  {
    name: 'events by topic from a ledger',
    sql: 'SELECT * FROM contract_events WHERE topic = $1 AND ledger >= $2 ORDER BY ledger LIMIT 50',
    params: ['topic-7', 1000],
    expectedIndex: /topic_ledger/,
  },
  {
    name: 'rejected events',
    sql: "SELECT * FROM contract_events WHERE status = 'rejected' ORDER BY indexed_at LIMIT 50",
    params: [],
    expectedIndex: /indexed_at/,
  },
];

function flatten(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flatten)];
}

// Applying the schema takes longer than Jest's default 5 s on a loaded machine.
jest.setTimeout(60_000);

describeDb('query plan regression tests', () => {
  let pool: Pool;

  beforeAll(async () => {
    await setupWorkerSchema();
    pool = createWorkerPool();
    await seedLargeVolumes(pool, { folders: 50_000, events: 100_000 });
  }, 120_000);

  afterAll(async () => {
    await pool.end();
    await teardownWorkerSchema();
  });

  it.each(HOT_QUERIES)('uses an index for $name', async ({ sql, params, expectedIndex }) => {
    const nodes = flatten(await explainJson(pool, sql, params));

    const indexes = nodes.flatMap((node) => node['Index Name'] ?? []);
    expect(indexes).toContainEqual(expect.stringMatching(expectedIndex));

    // Empty partitions may be scanned; the seeded tables may not.
    const scanned = nodes
      .filter((node) => node['Node Type'] === 'Seq Scan')
      .map((node) => node['Relation Name']);
    expect(scanned).not.toContain('folders');
    expect(scanned).not.toContain('contract_events_default');
  });
});
