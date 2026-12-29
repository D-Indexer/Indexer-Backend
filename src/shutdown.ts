import type { Server, ServerResponse } from 'node:http';
import type { RequestHandler } from 'express';

/**
 * Graceful shutdown, shared by the API (`src/server.ts`) and the indexer
 * (`src/indexer/main.ts`). All state lives in a `Lifecycle` instance that is
 * injected where it is needed, so two apps in one process never share it.
 */

export type ExitCode = 0 | 1;

type Log = (message: string, context?: Record<string, unknown>) => void;

export interface ShutdownLogger {
  info: Log;
  warn: Log;
  error: Log;
}

export interface Lifecycle {
  /** True from the moment shutdown is requested. */
  isShuttingDown(): boolean;
  /** Enter the shutting-down state. Returns false when it was already entered. */
  begin(): boolean;
  /** Aborted when shutdown starts, so loops and long polls can stop early. */
  readonly signal: AbortSignal;
  /** Number of responses that have not finished yet. */
  inFlight(): number;
  /** Tracks responses and marks them `Connection: close` during shutdown. Mount before any router. */
  readonly middleware: RequestHandler;
  /** Called every time a tracked response settles. Returns an unsubscribe function. */
  onSettled(listener: () => void): () => void;
}

export function createLifecycle(): Lifecycle {
  const controller = new AbortController();
  const responses = new Set<ServerResponse>();
  const listeners = new Set<() => void>();

  const markClosing = (res: ServerResponse): void => {
    if (!res.headersSent) res.setHeader('Connection', 'close');
  };

  return {
    signal: controller.signal,
    isShuttingDown: () => controller.signal.aborted,
    begin() {
      if (controller.signal.aborted) return false;
      controller.abort();
      // These requests are already running: let them finish, then drop the socket.
      for (const res of responses) markClosing(res);
      return true;
    },
    inFlight: () => responses.size,
    middleware(_req, res, next) {
      responses.add(res);
      res.once('close', () => {
        responses.delete(res);
        for (const listener of listeners) listener();
      });
      if (controller.signal.aborted) markClosing(res);
      next();
    },
    onSettled(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Stop accepting connections and wait for the in-flight responses. Idle
 * keep-alive sockets are closed at once; whatever is still open after
 * `forceCloseMs` is destroyed. Resolves true when everything drained by itself.
 */
export function drainHttpServer(
  server: Server,
  lifecycle: Lifecycle,
  options: { forceCloseMs: number; logger: ShutdownLogger }
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let forced = false;
    const forceClose = setTimeout(() => {
      forced = true;
      options.logger.warn('Force-closing remaining connections', {
        forceCloseMs: options.forceCloseMs,
        inFlight: lifecycle.inFlight(),
      });
      server.closeAllConnections();
    }, options.forceCloseMs);

    // A response whose headers were sent before shutdown keeps its socket open;
    // close it as soon as it goes idle instead of waiting for the keep-alive timeout.
    const unsubscribe = lifecycle.onSettled(() => {
      setImmediate(() => server.closeIdleConnections());
    });

    server.close((err) => {
      clearTimeout(forceClose);
      unsubscribe();
      if (err) reject(err);
      else resolve(!forced);
    });
    server.closeIdleConnections();
  });
}

export interface ShutdownStep {
  name: string;
  /** Resolve to false when the step finished without draining cleanly. */
  run: () => Promise<boolean | void>;
}

export interface ShutdownOptions {
  lifecycle: Lifecycle;
  logger: ShutdownLogger;
  timeoutMs: number;
  /** Run in order. A failing step does not stop the later ones. */
  steps: ShutdownStep[];
}

/**
 * Build the process's single shutdown function. It resolves to the exit code:
 * 0 when every step drained within `timeoutMs`, 1 otherwise. Repeated calls
 * return the same promise.
 */
export function createShutdown(options: ShutdownOptions): (reason: string) => Promise<ExitCode> {
  const { lifecycle, logger, timeoutMs, steps } = options;
  let result: Promise<ExitCode> | null = null;

  async function runSteps(): Promise<ExitCode> {
    let code: ExitCode = 0;
    for (const step of steps) {
      try {
        if ((await step.run()) === false) code = 1;
      } catch (err) {
        code = 1;
        logger.error('Shutdown step failed', {
          step: step.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return code;
  }

  async function run(reason: string): Promise<ExitCode> {
    logger.info('Shutdown requested', { reason });
    lifecycle.begin();

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<ExitCode>((resolve) => {
      timer = setTimeout(() => {
        logger.error('Shutdown timed out', { timeoutMs });
        resolve(1);
      }, timeoutMs);
    });
    const code = await Promise.race([runSteps(), timedOut]);
    clearTimeout(timer);
    logger.info('Shutdown complete', { exitCode: code });
    return code;
  }

  return (reason) => {
    if (result) logger.info('Shutdown already in progress', { reason });
    else result = run(reason);
    return result;
  };
}

/** IPC message that requests the same shutdown as SIGTERM (the message pm2 sends). */
export const SHUTDOWN_MESSAGE = 'shutdown';

/**
 * Exit through `shutdown` on SIGTERM and SIGINT. Windows never delivers SIGTERM
 * to a handler, so a supervisor that holds an IPC channel can send
 * `SHUTDOWN_MESSAGE` instead.
 */
export function exitOnShutdownRequest(
  shutdown: (reason: string) => Promise<ExitCode>,
  exit: (code: ExitCode) => void = (code) => process.exit(code)
): void {
  const handle = (reason: string): void => {
    void shutdown(reason).then(exit);
  };
  process.on('SIGTERM', handle);
  process.on('SIGINT', handle);
  if (process.send) {
    process.on('message', (message) => {
      if (message === SHUTDOWN_MESSAGE) handle('ipc');
    });
  }
}
