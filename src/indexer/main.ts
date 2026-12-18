import 'dotenv/config';
import { Client, Pool } from 'pg';
import { getDirectDatabaseUrl } from '../config/env';
import { createContainer } from '../container';
import { migrate } from '../db/migrate';
import { logger } from '../utils/logger';
import { redactUrl } from './rpc';
import { createIndexer } from './stellar';
import { createHealthServer } from './httpHealth';

/** How long to wait between attempts to re-acquire the indexer lock after failover. */
const LOCK_RETRY_INTERVAL_MS = 1_000;
/** Overall budget for re-acquiring the lock after a failover (must stay under 60s). */
const LOCK_RECOVERY_BUDGET_MS = 45_000;

/**
 * Holds the session-level advisory lock on a dedicated direct connection and
 * transparently re-acquires it after a failover (primary promotion).
 *
 * On promotion the old primary is demoted and the connection is terminated, so
 * the session lock disappears. We detect the loss, reconnect on the direct URL
 * and retry until the lock is held again (or the recovery budget expires).
 */
class IndexerLock {
  private client: Client | null = null;
  private held = false;
  private stopped = false;
  private recovering: Promise<void> | null = null;

  constructor(private readonly connectionString: string) {}

  async acquire(): Promise<void> {
    const client = new Client({ connectionString: this.connectionString });
    client.on('error', (err) => {
      logger.warn('Indexer lock connection error', { error: err.message });
      this.handleConnectionLoss(client);
    });
    client.on('end', () => {
      this.handleConnectionLoss(client);
    });
    await client.connect();
    if (!(await tryLockIndexer(client))) {
      await client.end().catch(() => undefined);
      throw new Error('Another indexer process holds the indexer lock');
    }
    this.client = client;
    this.held = true;
  }

  private handleConnectionLoss(client: Client): void {
    if (this.stopped || this.client !== client) return;
    this.client = null;
    this.held = false;
    logger.warn('Lost indexer lock connection; re-acquiring after failover');
    if (!this.recovering) {
      this.recovering = this.recover().finally(() => {
        this.recovering = null;
      });
    }
  }

  private async recover(): Promise<void> {
    const deadline = Date.now() + LOCK_RECOVERY_BUDGET_MS;
    while (!this.stopped && Date.now() < deadline) {
      try {
        await this.acquire();
        logger.info('Re-acquired indexer lock after failover');
        return;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('Another indexer process holds the indexer lock')) {
          logger.warn('Indexer lock held by another process; retrying', { message });
        } else {
          logger.warn('Failed to re-acquire indexer lock; retrying', { message });
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));
      }
    }
    if (!this.stopped) {
      logger.error('Could not re-acquire indexer lock within recovery budget');
    }
  }

  async waitUntilHeld(): Promise<void> {
    if (this.held) return;
    if (this.recovering) await this.recovering;
  }

  async close(): Promise<void> {
    this.stopped = true;
    const client = this.client;
    this.client = null;
    this.held = false;
    if (client) await client.end().catch(() => undefined);
  }
}
=======

/** Indexer process entrypoint: `npm run start:indexer` (or `dev:indexer`). */
async function main(): Promise<void> {
  const container = createContainer();
  const { db, env } = container;

  // Migrations are session-required: run them on a short-lived direct
  // connection, never through a transaction-mode pooler.
  const migrationPool = new Pool({ connectionString: getDirectDatabaseUrl(env), max: 1 });
  try {
    await migrate(migrationPool);
  } finally {
    await migrationPool.end();
  }

  logger.info('Connecting indexer', { rpc: redactUrl(env.STELLAR_RPC_URL) });

  const indexer = createIndexer(container.deps);

  // Start the cache LISTEN connection so this process receives NOTIFY messages
  // and invalidates its in-process cache. The indexer publishes NOTIFY messages
  // after applying events (see the publish point in src/indexer/stellar.ts);
  // if the LISTEN connection is down, cache staleness is bounded by the TTL.
  await startCacheListener();

  health.start();

  // Hold the indexer lock for the life of the process so `retry-rejected`
  // refuses to write the read model concurrently. This is a session-level
  // lock, so it needs a dedicated direct connection: through PgBouncer in
  // transaction mode the lock would land on a shared server connection and
  // either leak to other clients or vanish. See docs/database-connections.md.
  // The lock is re-acquired automatically after a failover (primary promotion).
  const indexerLock = new IndexerLock(getDirectDatabaseUrl(env));
  await indexerLock.acquire();

  const shutdown = async (signal: string) => {
    logger.info('Shutdown requested', { signal });
    const timeout = setTimeout(() => process.exit(1), env.SHUTDOWN_TIMEOUT_MS);
    timeout.unref();
    await health.stop();
    await indexer.stop();
    await db.end();
    await indexerLock.close();
    process.exit(0);
  };

  installProcessHandlers({
    logger,
    shutdown,
    isProduction: env.NODE_ENV === 'production',
  });
}

main().catch((err) => {
  logger.error('Indexer failed to start', {
    error: err instanceof Error ? err.message : err,
    stack: err instanceof Error ? err.stack : undefined,
  });
  process.exit(1);
});
