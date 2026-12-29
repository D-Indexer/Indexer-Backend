import type { RequestHandler } from 'express';
import { getContext, type Timings } from '../utils/context';

export interface ServerTimingOptions {
  /** Whether to send the `Server-Timing` header. */
  enabled: boolean;
  /** Requests at least this slow are logged with their breakdown. */
  slowThresholdMs: number;
}

const COUNT_UNITS: Record<string, [singular: string, plural: string]> = {
  db: ['query', 'queries'],
};

/** Server-Timing durations are in milliseconds; keep one decimal place. */
function round(ms: number): number {
  return Math.round(ms * 10) / 10;
}

/**
 * `Server-Timing` value for the recorded dependencies plus an `app` entry: the
 * recorded one, or whatever part of `elapsedMs` no dependency accounts for.
 */
export function buildServerTimingHeader(timings: Timings, elapsedMs: number): string {
  const { app, ...dependencies } = timings;
  const parts: string[] = [];
  let recorded = 0;
  for (const [name, { count, durationMs }] of Object.entries(dependencies)) {
    recorded += durationMs;
    const [singular, plural] = COUNT_UNITS[name] ?? ['call', 'calls'];
    parts.push(`${name};dur=${round(durationMs)};desc="${count} ${count === 1 ? singular : plural}"`);
  }
  parts.push(`app;dur=${round(app ? app.durationMs : Math.max(0, elapsedMs - recorded))}`);
  return parts.join(', ');
}

/**
 * Sends a `Server-Timing` header built from the request context's timings and
 * logs slow requests. Mount after `requestId`, which creates the context.
 */
export function serverTiming({ enabled, slowThresholdMs }: ServerTimingOptions): RequestHandler {
  return (req, res, next) => {
    const startedAt = performance.now();
    const context = getContext();
    const timings = context?.timings ?? {};
    let sent = false;

    const sendHeader = (): void => {
      if (!enabled || sent || res.headersSent) return;
      sent = true;
      res.setHeader('Server-Timing', buildServerTimingHeader(timings, performance.now() - startedAt));
    };

    // The header has to go out with the response head, so hook writeHead.
    const writeHead = res.writeHead as ((...args: unknown[]) => typeof res) | undefined;
    if (writeHead) {
      res.writeHead = ((...args: unknown[]) => {
        sendHeader();
        return writeHead.apply(res, args);
      }) as typeof res.writeHead;
    }

    res.on('finish', () => {
      sendHeader();
      const recorded = Object.values(timings).reduce((sum, entry) => sum + entry.durationMs, 0);
      const totalMs = Math.max(performance.now() - startedAt, recorded);
      if (totalMs < slowThresholdMs) return;
      // eslint-disable-next-line no-console -- operators see slow requests at any LOG_LEVEL
      console.warn(
        `Slow request ${context?.requestId ?? req.id} ${req.method} ${req.originalUrl}: ${round(totalMs)} ms ` +
          `(${buildServerTimingHeader(timings, totalMs)})`
      );
    });

    next();
  };
}
