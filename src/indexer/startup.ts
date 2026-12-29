/**
 * Indexer startup orchestration.
 *
 * The order is deliberate:
 *   1. migrate
 *   2. acquire the single-writer advisory lock (direct connection)
 *   3. start the cache LISTEN connection
 *   4. start the embedded health server
 *   5. start the indexer loop
 *
 * A replica that does not hold the lock fails before opening the health port,
 * so it can never report `ready` while another replica is indexing. The lock
 * connection is watched: if it drops, the lock is gone, so the process stops
 * and exits non-zero for the orchestrator to restart it.
 */

export interface StartupLock {
  /** Register the callback invoked if the lock connection is lost. */
  onLost(handler: (err?: unknown) => void): void;
  /** Release the lock and close its connection. */
  release(): Promise<void>;
}

export interface StartupHealthServer {
  close(): Promise<void>;
}

export interface StartupIndexer {
  start(): void;
  stop(): Promise<void>;
}

export interface StartupLogger {
  info(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

export interface StartupDependencies {
  migrate(): Promise<void>;
  acquireLock(): Promise<StartupLock>;
  startCacheListener(): void;
  startHealth(): Promise<StartupHealthServer>;
  createIndexer(): StartupIndexer;
  installProcessHandlers(handlers: { shutdown: (reason: string) => Promise<void> }): void;
  /** Extra resources to stop during shutdown (DB pools, listeners, ...). */
  stopExtras?: () => Promise<void>;
  logger?: StartupLogger;
  exit?: (code: number) => void;
}

export interface RunningIndexerProcess {
  lock: StartupLock;
  health: StartupHealthServer;
  indexer: StartupIndexer;
  shutdown(reason: string): Promise<void>;
}

export async function startIndexerProcess(deps: StartupDependencies): Promise<RunningIndexerProcess> {
  const logger: StartupLogger = deps.logger ?? { info: () => undefined, error: () => undefined };
  const exit = deps.exit ?? ((code: number) => process.exit(code));

  await deps.migrate();

  // The lock must be acquired before anything observable (health server,
  // cache listener, polling) starts.
  const lock = await deps.acquireLock();

  deps.startCacheListener();
  const health = await deps.startHealth();
  const indexer = deps.createIndexer();
  indexer.start();

  let stopping = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info('Shutdown requested', { reason });
    try {
      await health.close();
    } catch {
      // best effort
    }
    try {
      await indexer.stop();
    } catch {
      // best effort
    }
    try {
      await deps.stopExtras?.();
    } catch {
      // best effort
    }
    try {
      await lock.release();
    } catch {
      // best effort
    }
  };

  deps.installProcessHandlers({ shutdown });

  lock.onLost((err) => {
    logger.error('Indexer lock lost; stopping and exiting', {
      error: err instanceof Error ? err.message : err,
    });
    void shutdown('lock-lost').finally(() => exit(1));
  });

  logger.info('Indexer startup complete');
  return { lock, health, indexer, shutdown };
}
