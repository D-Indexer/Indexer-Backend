import 'dotenv/config';
import { createApp } from './app';
import { createContainer, toAppDeps } from './container';
import { createShutdown, drainHttpServer, exitOnShutdownRequest } from './shutdown';
import { logger } from './utils/logger';
import { installProcessHandlers } from './utils/process';

/**
 * API process entrypoint: reads the environment, starts I/O and wires up
 * shutdown. The indexer runs separately, see `src/indexer/main.ts`.
 */
const container = createContainer();
const { env, pool, lifecycle } = container;

const server = createApp(toAppDeps(container)).listen(env.PORT, (err?: Error) => {
  if (err) {
    logger.error('Server failed to start', { error: err.message });
    process.exit(1);
  }
  const address = server.address();
  logger.info('Server started', {
    port: typeof address === 'object' && address ? address.port : env.PORT,
    nodeEnv: env.NODE_ENV,
  });
});

const shutdown = createShutdown({
  lifecycle,
  logger,
  timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  steps: [
    {
      name: 'http',
      run: () => drainHttpServer(server, lifecycle, { forceCloseMs: env.SHUTDOWN_FORCE_CLOSE_MS, logger }),
    },
    { name: 'database', run: () => pool.end() },
  ],
});

exitOnShutdownRequest(shutdown);
installProcessHandlers({ logger, shutdown });
