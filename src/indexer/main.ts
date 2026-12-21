import 'dotenv/config';
import { Client, Pool } from 'pg';
import { getDirectDatabaseUrl } from '../config/env';
import { createContainer, toIndexerDeps } from '../container';
import { startCacheInvalidationListener, stopCacheInvalidationListener } from '../db/client';
import { migrate } from '../db/migrate';
import { logger } from '../utils/logger';
import { installProcessHandlers } from '../utils/process';
import { HealthTracker, startHealthServer, type HealthServer } from './httpHealth';
import { holdsIndexerLock, tryLockIndexer, unlockIndexer } from './lock';
import { redactUrl } from './rpc';
import { createIndexer } from './stellar';
import { startIndexerProcess } from './startup';

/**
 * Indexer process entrypoint: `npm run start:indexer` (or `dev:indexer`).
 *
 * Startup order: migrate -> advisory lock -> cache listener -> health server
 * -> indexer.start(). See `startup.ts` for the orchestration and lock-loss
 * handling.
 */
async function main(): Promise<void> {
  const container = createContainer();
  const { env, pool } = container;
  const indexerDeps = toIndexerDeps(container);

  const tracker = new HealthTracker({
    pollIntervalMs: env.INDEXER_POLL_INTERVAL_MS,
    tickWindowMultiplier: env.INDEXER_TICK_WINDOW_MULTIPLIER,
    staleAfterMs: env.INDEXER_STALE_AFTER_MS,
  });

  let healthServer: HealthServer | null = null;

  logger.info('Connecting indexer', { rpc: redactUrl(env.STELLAR_RPC_URL) });

  let runningProcess: Awaited<ReturnType<typeof startIndexerProcess>> | undefined;
  let shutdownStarted = false;
  const signalShutdown = async (signal: string): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    const timeout = setTimeout(() => process.exit(1), env.SHUTDOWN_TIMEOUT_MS);
    timeout.unref();
    await runningProcess?.shutdown(signal);
    clearTimeout(timeout);
    process.exit(0);
  };

  const running = await startIndexerProcess({
    logger,
    migrate: async () => {
      // Migrations are session-required: run them on a short-lived direct
      // connection, never through a transaction-mode pooler.
      const migrationPool = new Pool({ connectionString: getDirectDatabaseUrl(env), max: 1 });
      try {
        await migrate(migrationPool);
      } finally {
        await migrationPool.end();
      }
    },
    acquireLock: async () => {
      // Session-level advisory lock on a dedicated direct connection. Through
      // PgBouncer transaction pooling the lock would land on a shared server
      // connection. See docs/database-connections.md.
      const lockClient = new Client({ connectionString: getDirectDatabaseUrl(env) });
      await lockClient.connect();
      if (!(await tryLockIndexer(lockClient))) {
        await lockClient.end().catch(() => undefined);
        throw new Error('Another indexer process holds the indexer lock');
      }
      let ended = false;
      let lostHandler: ((err?: unknown) => void) | undefined;
      const onError = (err: Error) => {
        if (ended) return;
        ended = true;
        lostHandler?.(err);
      };
      const onEnd = () => {
        if (ended) return;
        ended = true;
        lostHandler?.(new Error('Indexer lock connection closed'));
      };
      lockClient.on('error', onError);
      lockClient.on('end', onEnd);

      return {
        onLost: (handler) => {
          lostHandler = handler;
          // If the connection dropped between acquisition and handler wiring,
          // surface it immediately.
          if (ended) handler(new Error('Indexer lock connection closed'));
        },
        release: async () => {
          ended = true;
          lockClient.removeListener('error', onError);
          lockClient.removeListener('end', onEnd);
          try {
            if (await holdsIndexerLock(lockClient).catch(() => false)) {
              await unlockIndexer(lockClient);
            }
          } catch {
            // The connection may already be gone.
          }
          await lockClient.end().catch(() => undefined);
        },
      };
    },
    startCacheListener: () => {
      // The LISTEN connection is on the direct URL; the indexer publishes
      // NOTIFY messages after applying events.
      startCacheInvalidationListener();
    },
    startHealth: async () => {
      healthServer = await startHealthServer(tracker, env.INDEXER_HTTP_PORT);
      return healthServer;
    },
    createIndexer: () =>
      createIndexer({
        ...indexerDeps,
        // Entry point starts polling only after health and lock are ready.
        autoStart: false,
        onTick: (ok) => {
          if (ok) {
            tracker.recordTick();
            tracker.recordPage(tracker.getState().currentPage ?? 0);
          } else {
            tracker.recordFailure(0);
          }
        },
      }),
    installProcessHandlers: ({ shutdown }) => {
      installProcessHandlers({ logger, shutdown });
      process.once('SIGTERM', () => void signalShutdown('SIGTERM'));
      process.once('SIGINT', () => void signalShutdown('SIGINT'));
    },
    stopExtras: async () => {
      await stopCacheInvalidationListener();
      await pool.end();
    },
    exit: (code) => process.exit(code),
  });

  runningProcess = running;
  void healthServer;
}

main().catch((err) => {
  logger.error('Indexer failed to start', {
    error: err instanceof Error ? err.message : err,
    stack: err instanceof Error ? err.stack : undefined,
  });
  process.exit(1);
});
