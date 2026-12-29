import type { logger as defaultLogger } from './logger';

type Logger = Pick<typeof defaultLogger, 'error'>;

export interface ProcessHandlersOptions {
  logger: Logger;
  shutdown: (reason: string) => Promise<unknown> | void;
}

const SHUTDOWN_TIMEOUT_MS = 10_000;

function isProduction(): boolean {
  return process.env['NODE_ENV'] === 'production';
}

function formatError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return { message: err.message, ...(err.stack === undefined ? {} : { stack: err.stack }) };
  }
  return { message: String(err) };
}

async function runShutdown(
  shutdown: (reason: string) => Promise<unknown> | void,
  reason: string,
  logger: Logger
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit', { reason, timeoutMs: SHUTDOWN_TIMEOUT_MS });
      resolve();
    }, SHUTDOWN_TIMEOUT_MS);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  try {
    await Promise.race([Promise.resolve(shutdown(reason)), timeout]);
  } catch (err) {
    const { message, stack } = formatError(err);
    logger.error('Error during graceful shutdown', { reason, err: message, stack });
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function installProcessHandlers({ logger, shutdown }: ProcessHandlersOptions): void {
  process.on('uncaughtException', (err: Error) => {
    const { message, stack } = formatError(err);
    logger.error('Uncaught exception; shutting down', { err: message, stack });
    void runShutdown(shutdown, 'uncaughtException', logger).finally(() => {
      process.exit(1);
    });
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const { message, stack } = formatError(reason);
    if (isProduction()) {
      logger.error('Unhandled rejection; shutting down', { err: message, stack });
      void runShutdown(shutdown, 'unhandledRejection', logger).finally(() => {
        process.exit(1);
      });
    } else {
      logger.error('Unhandled rejection (non-fatal in development)', { err: message, stack });
    }
  });
}

export function logStartupFailure(logger: Logger, err: unknown, context?: Record<string, unknown>): void {
  const { message, stack } = formatError(err);
  logger.error('Startup failure', { ...context, err: message, stack });
}
