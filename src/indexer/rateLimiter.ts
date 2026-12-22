import { incrementCounter } from './metrics';

/** `high` is indexing; `low` is TTL probing and enrichment. */
export type RpcPriority = 'high' | 'low';

export type RateLimiterOptions = {
  /** Sustained requests per second. */
  rps: number;
  /** Requests that may be sent back-to-back after an idle period. */
  burst: number;
};

export const DEFAULT_RPC_RPS = 10;
export const DEFAULT_RPC_BURST = 1;
/** Upper bound on a server-requested pause, so a bad header can't stall indexing. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

type Waiter = { grant: () => void };

/** Token bucket with two priority lanes: queued `high` callers always go first. */
export class RateLimiter {
  private readonly lanes: Record<RpcPriority, Waiter[]> = { high: [], low: [] };
  private readonly ratePerMs: number;
  private readonly burst: number;
  private tokens: number;
  private refilledAt = performance.now();
  private pausedUntil = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: RateLimiterOptions) {
    this.ratePerMs = options.rps / 1000;
    this.burst = options.burst;
    this.tokens = options.burst;
  }

  /** Resolves when a request may be sent; rejects if `signal` aborts first. */
  acquire(priority: RpcPriority, signal?: AbortSignal): Promise<void> {
    const queuedAt = performance.now();
    return new Promise<void>((resolve, reject) => {
      const lane = this.lanes[priority];
      const onAbort = () => {
        lane.splice(lane.indexOf(waiter), 1);
        reject(new Error('Aborted while waiting for the RPC rate limiter'));
      };
      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          incrementCounter(
            'indexer_rpc_limiter_wait_seconds_total',
            'Time RPC calls spent waiting for the client-side rate limiter.',
            { priority },
            (performance.now() - queuedAt) / 1000
          );
          resolve();
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      lane.push(waiter);
      this.drain();
    });
  }

  /** Send nothing for at least `ms`. Never shortens an existing pause. */
  pause(ms: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, performance.now() + ms);
  }

  private drain(): void {
    if (this.timer) return;
    for (;;) {
      const lane = this.lanes.high.length > 0 ? this.lanes.high : this.lanes.low;
      if (lane.length === 0) return;
      const now = performance.now();
      this.tokens = Math.min(this.burst, this.tokens + (now - this.refilledAt) * this.ratePerMs);
      this.refilledAt = now;
      const refillMs = this.tokens >= 1 ? 0 : (1 - this.tokens) / this.ratePerMs;
      const waitMs = Math.max(this.pausedUntil - now, refillMs);
      if (waitMs > 0) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.drain();
        }, Math.ceil(waitMs));
        return;
      }
      this.tokens -= 1;
      lane.shift()?.grant();
    }
  }
}

const limiters = new Map<string, RateLimiter>();

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The limiter shared by every client of `url` in this process. */
export function limiterFor(url: string): RateLimiter {
  let limiter = limiters.get(url);
  if (!limiter) {
    limiter = new RateLimiter({
      rps: positiveNumber(process.env['STELLAR_RPC_RPS'], DEFAULT_RPC_RPS),
      burst: Math.max(1, positiveNumber(process.env['STELLAR_RPC_BURST'], DEFAULT_RPC_BURST)),
    });
    limiters.set(url, limiter);
  }
  return limiter;
}

/** Parse `Retry-After` (delta-seconds or HTTP-date) into a delay, or null when unusable. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | null {
  const value = header?.trim();
  if (!value) return null;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isNaN(ms) ? null : Math.min(Math.max(0, ms), MAX_RETRY_AFTER_MS);
}
