import { performance } from 'node:perf_hooks';
import { Command } from 'commander';
import { addr, makeEvent, str, u32 } from '../__tests__/eventFixtures.js';

export interface DevSeedOptions {
  folders: number;
  seed: number;
  dsn?: string;
  batchSize?: number;
}

export interface DevSeedSummary {
  folders: number;
  events: number;
  batches: number;
  elapsedMs: number;
  dataset: 'synthetic';
  dsn: string;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/**
 * Parse a DSN and return its hostname, or null when it cannot be parsed.
 */
export function dsnHost(dsn: string): string | null {
  try {
    const url = new URL(dsn);
    return url.hostname.toLowerCase();
  } catch {
    // Support libpq-style key/value DSNs, e.g. "host=localhost dbname=app"
    const match = /(?:^|\s)host=([^\s]+)/i.exec(dsn);
    return match ? match[1].toLowerCase() : null;
  }
}

/**
 * Throws when the target DSN is not clearly local or when running in production.
 */
export function assertLocalDsn(dsn: string, env: NodeJS.ProcessEnv = process.env): void {
  if ((env.NODE_ENV ?? '').toLowerCase() === 'production') {
    throw new Error('Refusing to seed: NODE_ENV=production');
  }

  const host = dsnHost(dsn);
  if (!host) {
    throw new Error(`Refusing to seed: unable to determine host from DSN "${dsn}"`);
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to seed: DSN host "${host}" is not local. Only localhost/127.0.0.1/::1 are allowed.`,
    );
  }
}

/** Deterministic PRNG (mulberry32) so a given --seed always produces the same dataset. */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SyntheticEvent {
  type: string;
  payload: Record<string, unknown>;
  ledger: number;
  txHash: string;
  timestamp: string;
}

/**
 * Generate a synthetic but valid event history for `folders` folders.
 * Uses the shared test builders so payloads match the real event schema.
 */
export function generateSyntheticEvents(folders: number, seed: number): SyntheticEvent[] {
  const rng = createRng(seed);
  const events: SyntheticEvent[] = [];
  const baseTime = Date.UTC(2024, 0, 1);
  let ledger = 1;

  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];

  for (let i = 0; i < folders; i++) {
    const folderId = u32(i + 1);
    const owner = addr(rng);
    const createdAt = new Date(baseTime + i * 1000).toISOString();

    events.push({
      type: 'folder.created',
      payload: makeEvent('folder.created', {
        folderId,
        owner,
        name: str(rng, 8, 32),
      }),
      ledger: ledger++,
      txHash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
      timestamp: createdAt,
    });

    // A realistic mix of follow-up activity per folder.
    const activity = Math.floor(rng() * 4);
    for (let a = 0; a < activity; a++) {
      const kind = pick(['folder.updated', 'folder.shared', 'folder.archived'] as const);
      events.push({
        type: kind,
        payload: makeEvent(kind, {
          folderId,
          actor: addr(rng),
          note: str(rng, 4, 24),
        }),
        ledger: ledger++,
        txHash: `0x${(events.length + 1).toString(16).padStart(64, '0')}`,
        timestamp: new Date(baseTime + i * 1000 + (a + 1) * 250).toISOString(),
      });
    }
  }

  return events;
}

/** Minimal handler/projection contract used by the seeder. */
export interface SeedPipeline {
  applyBatch(events: SyntheticEvent[]): Promise<void>;
  markDataset(dataset: 'synthetic'): Promise<void>;
  close(): Promise<void>;
}

/**
 * Load the real handler/projection pipeline for the given DSN.
 * Kept behind a dynamic import so the CLI can be unit-tested without a database.
 */
async function loadPipeline(dsn: string): Promise<SeedPipeline> {
  const mod = (await import('../indexer/pipeline.js')) as {
    createPipeline?: (dsn: string) => Promise<SeedPipeline>;
  };
  if (!mod.createPipeline) {
    throw new Error('Indexer pipeline does not export createPipeline(dsn)');
  }
  return mod.createPipeline(dsn);
}

export async function runDevSeed(
  options: DevSeedOptions,
  deps: { pipeline?: SeedPipeline; env?: NodeJS.ProcessEnv } = {},
): Promise<DevSeedSummary> {
  const dsn = options.dsn ?? process.env.DATABASE_URL ?? '';
  if (!dsn) {
    throw new Error('Refusing to seed: no DSN provided (set DATABASE_URL or pass --dsn)');
  }

  assertLocalDsn(dsn, deps.env ?? process.env);

  const folders = Math.max(0, Math.floor(options.folders));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 1000));

  const started = performance.now();
  const events = generateSyntheticEvents(folders, options.seed);

  const pipeline = deps.pipeline ?? (await loadPipeline(dsn));
  let batches = 0;
  try {
    for (let i = 0; i < events.length; i += batchSize) {
      await pipeline.applyBatch(events.slice(i, i + batchSize));
      batches++;
    }
    await pipeline.markDataset('synthetic');
  } finally {
    await pipeline.close();
  }

  const elapsedMs = performance.now() - started;
  return {
    folders,
    events: events.length,
    batches,
    elapsedMs,
    dataset: 'synthetic',
    dsn,
  };
}

export function registerDevCommand(program: Command): void {
  const dev = program.command('dev').description('Developer utilities');

  dev
    .command('seed')
    .description('Seed a local database with a synthetic dataset')
    .option('--folders <n>', 'number of folders to generate', (v) => Number.parseInt(v, 10), 1000)
    .option('--seed <n>', 'PRNG seed for deterministic output', (v) => Number.parseInt(v, 10), 42)
    .option('--dsn <dsn>', 'target database DSN (defaults to DATABASE_URL)')
    .option('--batch-size <n>', 'events applied per batch', (v) => Number.parseInt(v, 10), 1000)
    .action(async (opts: DevSeedOptions) => {
      try {
        const summary = await runDevSeed(opts);
        const seconds = (summary.elapsedMs / 1000).toFixed(2);
        console.log(
          `Seeded ${summary.folders} folders (${summary.events} events in ${summary.batches} batches) ` +
            `into ${summary.dsn} as dataset="${summary.dataset}" in ${seconds}s`,
        );
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });
}