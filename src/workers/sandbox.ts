import { Worker } from 'worker_threads';
import { fileURLToPath } from 'url';
import path from 'path';

/**
 * Runs untrusted parsing work in a resource-limited worker thread.
 *
 * The worker is terminated on wall-clock timeout, on heap/stack exhaustion and
 * on any uncaught crash, so a parser bug can never take down the API process.
 * Callers translate `SandboxError` into a 422 for the upload request only.
 */
export class SandboxError extends Error {
  readonly kind: 'timeout' | 'crash' | 'limit';
  constructor(kind: 'timeout' | 'crash' | 'limit', message: string) {
    super(message);
    this.name = 'SandboxError';
    this.kind = kind;
  }
}

export interface SandboxOptions {
  /** Wall-clock budget in milliseconds; the worker is terminated when exceeded. */
  timeoutMs: number;
  /** V8 heap limit for the worker, in megabytes. */
  maxOldGenerationSizeMb?: number;
  /** V8 young-generation heap limit, in megabytes. */
  maxYoungGenerationSizeMb?: number;
  /** Native stack size for the worker, in megabytes. */
  stackSizeMb?: number;
}

const DEFAULT_OPTIONS: Required<SandboxOptions> = {
  timeoutMs: 5000,
  maxOldGenerationSizeMb: 128,
  maxYoungGenerationSizeMb: 32,
  stackSizeMb: 4,
};

function resolveWorkerScript(script: string): string {
  // `script` is a path relative to this module, e.g. './pdfWorker.js'.
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, script);
}

/**
 * Execute `script` (a worker entry file next to this module) with `payload`
 * posted to it. The worker must `parentPort.postMessage(result)` exactly once.
 */
export function runInSandbox<T>(script: string, payload: unknown, options: SandboxOptions): Promise<T> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const workerPath = resolveWorkerScript(script);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };

    const worker = new Worker(workerPath, {
      workerData: payload,
      resourceLimits: {
        maxOldGenerationSizeMb: opts.maxOldGenerationSizeMb,
        maxYoungGenerationSizeMb: opts.maxYoungGenerationSizeMb,
        stackSizeMb: opts.stackSizeMb,
      },
      // Parsers must not inherit the API process's stdio or env secrets.
      stdout: true,
      stderr: true,
      env: {},
    });

    const timer = setTimeout(() => {
      finish(() => reject(new SandboxError('timeout', 'Parsing timed out')));
    }, opts.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    worker.once('message', (message: T) => {
      finish(() => resolve(message));
    });

    worker.once('error', (err: Error) => {
      const isLimit = /heap|allocation failed|out of memory|stack/i.test(err.message ?? '');
      finish(() =>
        reject(new SandboxError(isLimit ? 'limit' : 'crash', isLimit ? 'Parser exceeded resource limits' : 'Parser crashed')),
      );
    });

    worker.once('exit', (code: number) => {
      if (code !== 0) {
        finish(() => reject(new SandboxError('crash', 'Parser exited unexpectedly')));
      }
    });
  });
}
