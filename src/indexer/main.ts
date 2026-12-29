import 'dotenv/config';
import { Client, Pool } from 'pg';
import { getDirectDatabaseUrl, getIndexerDatabaseUrl, loadEnv, rpcHeaders, rpcUrls } from '../config/env';
import { createPool, waitForDatabase } from '../db/client';
import { migrate } from '../db/migrate';
import { reconcileCid } from '../ipfs/reconcile';
import { createLifecycle, createShutdown, exitOnShutdownRequest } from '../shutdown';
import { logger } from '../utils/logger';
import { installProcessHandlers, logStartupFailure } from '../utils/process';
import { HealthTracker, loadHealthConfig, startHealthServer } from './httpHealth';
import { checkRpcVersion, createFailoverEventSource, redactUrl } from './rpc';
import { createIndexer, tryLockIndexer, validateStartup, type IndexerDependencies } from './stellar';

/** Indexer process entrypoint: `npm run start:indexer` (or `dev:indexer`). */
async function main(): Promise<void> {
  const env = loadEnv();
  const lifecycle = createLifecycle();
  const directUrl = getDirectDatabaseUrl(env);

  // Migrations are session-required: run them on a short-lived direct
  // connection, never through a transaction-mode pooler.
  const migrationPool = new Pool({ connectionString: directUrl, max: 1 });
  try {
    await waitForDatabase(migrationPool, {
      timeoutMs: env.DB_WAIT_TIMEOUT_MS,
      maxDelayMs: env.DB_WAIT_MAX_DELAY_MS,
    });
    await migrate(migrationPool);
  } finally {
    await migrationPool.end();
  }

  const urls = rpcUrls(env);
  logger.info('Connecting indexer', { rpc: urls.map(redactUrl) });

  const db = createPool(getIndexerDatabaseUrl(env), env);
  const health = new HealthTracker(loadHealthConfig(env));
  const contractIds = env.FOLDER_CONTRACT_IDS.length > 0 ? env.FOLDER_CONTRACT_IDS : [env.FOLDER_CONTRACT_ID];

  const deps: IndexerDependencies = {
    db,
    rpc: createFailoverEventSource({
      urls,
      timeoutMs: env.STELLAR_RPC_TIMEOUT_MS,
      headers: rpcHeaders(env),
    }),
    config: {
      contractId: contractIds[0] ?? env.FOLDER_CONTRACT_ID,
      contractIds,
      network: env.STELLAR_NETWORK,
      networkPassphrase: env.STELLAR_NETWORK_PASSPHRASE,
      pollIntervalMs: env.INDEXER_POLL_INTERVAL_MS,
      pageLimit: env.INDEXER_PAGE_LIMIT,
      onRetentionGap: env.INDEXER_ON_RETENTION_GAP,
      maxBackoffMs: env.INDEXER_MAX_BACKOFF_MS,
      maxPagesPerTick: env.INDEXER_MAX_PAGES_PER_TICK,
      maxGapResumeAttempts: env.INDEXER_MAX_GAP_RESUME_ATTEMPTS,
      tickTimeoutMs: env.INDEXER_TICK_TIMEOUT_MS,
      shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
      ...(env.INDEXER_START_LEDGER === undefined ? {} : { startLedger: env.INDEXER_START_LEDGER }),
    },
    onCidApplied: async (cid) => {
      await reconcileCid(db, cid);
    },
    observer: {
      tickFinished: () => health.recordTick(),
      pageIndexed: (ledger) => health.recordPage(ledger),
      tickFailed: (backoffMs) => health.recordFailure(backoffMs),
      halted: () => health.markHalted(),
    },
    signal: lifecycle.signal,
  };

  const version = await checkRpcVersion(deps.rpc, env.INDEXER_RPC_VERSION_POLICY);
  if (!version.supported) logger.warn('Untested Soroban RPC version', { version: version.version });
  await validateStartup(deps);

  // Hold the indexer lock for the life of the process so `retry-rejected`
  // refuses to write the read model concurrently. This is a session-level
  // lock, so it needs a dedicated direct connection: through PgBouncer in
  // transaction mode the lock would land on a shared server connection and
  // either leak to other clients or vanish. See docs/database-connections.md.
  const lockClient = new Client({ connectionString: directUrl });
  await lockClient.connect();
  if (!(await tryLockIndexer(lockClient))) {
    await lockClient.end();
    throw new Error('Another indexer process holds the indexer lock');
  }

  const healthServer = await startHealthServer(health, env.INDEXER_HTTP_PORT);
  const indexer = createIndexer(deps);

  const shutdown = createShutdown({
    lifecycle,
    logger,
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    steps: [
      { name: 'indexer', run: () => indexer.stop() },
      { name: 'health', run: () => healthServer.close() },
      { name: 'database', run: () => db.end() },
      { name: 'lock', run: () => lockClient.end() },
    ],
  });
  exitOnShutdownRequest(shutdown);
  installProcessHandlers({ logger, shutdown });

  // Losing this connection releases the lock, so another writer could start.
  lockClient.on('error', (err) => {
    logger.error('Lost the indexer lock connection', { error: err.message });
    void shutdown('lock connection lost').then(() => process.exit(1));
  });
}

main().catch((err: unknown) => {
  logStartupFailure(logger, err);
  process.exit(1);
});
