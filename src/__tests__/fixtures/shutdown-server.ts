/**
 * The API as its entrypoint runs it (`src/server.ts`), but with in-memory
 * dependencies and an ephemeral port. Started as a child process by
 * shutdown.integration.test.ts, which talks to it over IPC.
 */
import type { AddressInfo } from 'node:net';
import type { Pool } from 'pg';
import { createApp } from '../../app';
import { createContainer, toAppDeps } from '../../container';
import { createShutdown, drainHttpServer, exitOnShutdownRequest } from '../../shutdown';

const container = createContainer();
const { env, lifecycle } = container;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const app = createApp({
  ...toAppDeps(container),
  db: { waitingCount: 0, query: async () => ({ rows: [] }) } as unknown as Pool,
  services: {
    ...container.services,
    templates: {
      // Holds the request open until the test lets it finish (or never does).
      listTemplates: () =>
        new Promise((resolve) => {
          process.on('message', (message) => {
            if (message === 'finish') resolve([]);
          });
          process.send?.('request-started');
        }),
      getTemplate: async () => null,
    },
  },
});

const server = app.listen(0, '127.0.0.1', () => {
  process.send?.({ port: (server.address() as AddressInfo).port });
});

lifecycle.signal.addEventListener('abort', () => {
  // Runs before the drain starts; the test waits for the listener to be closed.
  setImmediate(() => process.send?.('shutdown-started'));
});

exitOnShutdownRequest(
  createShutdown({
    lifecycle,
    logger,
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    steps: [
      {
        name: 'http',
        run: () => drainHttpServer(server, lifecycle, { forceCloseMs: env.SHUTDOWN_FORCE_CLOSE_MS, logger }),
      },
    ],
  })
);
