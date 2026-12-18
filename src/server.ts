import 'dotenv/config';
import type { ServerResponse } from 'node:http';
import { createApp } from './app';
import { createContainer } from './container';
import { Lifecycle, type Component } from './lifecycle';
import { markShuttingDown } from './shutdown';
import { logger } from './utils/logger';
import { installProcessHandlers } from './utils/process';
import { initErrorReporter, getErrorReporter } from './utils/errorReporter';

/**
 * API process entrypoint.
 *
 * This is one of the only modules allowed to read environment variables and
 * start I/O. Everything else receives its dependencies explicitly from the
 * composition root (`src/container.ts`). The indexer runs separately: see
 * `src/indexer/main.ts`.
 */
const container = createContainer();
const { env, pool } = container;
const app = createApp(container.deps);

const lifecycle = new Lifecycle(logger);
const abortController = new AbortController();

/**
 * Register every long-lived component in dependency order. The Postgres pool
 * is registered last so it is stopped first-to-last in reverse: dependents
 * (cache listener, job runner, outbox dispatcher) stop before `pool.end()`.
 */
function registerComponents(): void {
  const cacheListener = container.cacheListener;
  if (cacheListener) {
    lifecycle.register({
      name: 'cache-listener',
      start: (signal) => cacheListener.start(signal),
      stop: (deadline) => cacheListener.stop(deadline),
      health: () => cacheListener.health(),
    });
  }

  const jobRunner = container.jobRunner;
  if (jobRunner) {
    lifecycle.register({
      name: 'job-runner',
      start: (signal) => jobRunner.start(signal),
      stop: (deadline) => jobRunner.stop(deadline),
      health: () => jobRunner.health(),
    });
  }

  const outboxDispatcher = container.outboxDispatcher;
  if (outboxDispatcher) {
    lifecycle.register({
      name: 'outbox-dispatcher',
      start: (signal) => outboxDispatcher.start(signal),
      stop: (deadline) => outboxDispatcher.stop(deadline),
      health: () => outboxDispatcher.health(),
    });
  }

  const poolComponent: Component = {
    name: 'postgres-pool',
    start: async () => {
      // Pool is created eagerly by the container; nothing to start.
    },
    stop: async () => {
      await pool.end();
    },
    health: () => ({ status: 'up' }),
  };
  lifecycle.register(poolComponent);
}

registerComponents();

const errorReporter = initErrorReporter({
  dsn: env.ERROR_TRACKING_DSN,
  environment: env.NODE_ENV,
  release: env.RELEASE_VERSION,
  logger,
});

/** In-flight responses, so shutdown can mark them `Connection: close`. */
const inFlight = new Set<ServerResponse>();

app.use((_req, res, next) => {
  if (isShuttingDown()) {
    res.setHeader('Connection', 'close');
    res.setHeader('Retry-After', '1');
  }
  inFlight.add(res);
  res.on('close', () => inFlight.delete(res));
  next();
});

const server = app.listen(env.PORT, () => {
  logger.info('Server started', { port: env.PORT, nodeEnv: env.NODE_ENV });
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    logger.info('Shutdown already in progress', { signal });
    return;
  }
  shuttingDown = true;
  markShuttingDown();

  logger.info('Shutdown requested', { signal });

  const timeout = setTimeout(() => {
    logger.error('Shutdown timed out', { timeoutMs: env.SHUTDOWN_TIMEOUT_MS });
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS);
  timeout.unref();

  // Force-close whatever is still open before the hard timeout.
  const forceClose = setTimeout(() => {
    logger.warn('Force-closing remaining connections', { forceCloseMs: env.SHUTDOWN_FORCE_CLOSE_MS });
    closeAllConnections();
  }, env.SHUTDOWN_FORCE_CLOSE_MS);
  forceClose.unref();

  // Ask in-flight responses to close their connection once they finish.
  for (const res of inFlight) {
    if (!res.headersSent) res.setHeader('Connection', 'close');
  }

  // Stop accepting new connections and close idle keep-alive sockets.
  closeIdleConnections();

  const deadline = Date.now() + env.SHUTDOWN_TIMEOUT_MS;

  try {
    // Stop components in reverse dependency order. The pool is last, so
    // dependents always finish before `pool.end()` is called.
    await lifecycle.stopAll(deadline);
  } catch (componentErr) {
    logger.error('Component shutdown failed', {
      error: componentErr instanceof Error ? componentErr.message : String(componentErr),
    });
    clearTimeout(forceClose);
    clearTimeout(timeout);
    process.exit(1);
  }

  server.close(async (err) => {
    clearTimeout(forceClose);
    if (err) {
      logger.error('HTTP server close failed', { error: err.message });
      clearTimeout(timeout);
      process.exit(1);
    }

    clearTimeout(timeout);
    logger.info('Shutdown complete');
    process.exit(0);
  });
}

process.on('SIGTERM', () => {
  abortController.abort();
  void shutdown('SIGTERM');
});

process.on('SIGINT', () => {
  abortController.abort();
  void shutdown('SIGINT');
});

installProcessHandlers({
  logger,
  shutdown,
  errorReporter: getErrorReporter(),
  isProduction: env.NODE_ENV === 'production',
});

export default app;