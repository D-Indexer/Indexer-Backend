import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { getContext, runWithContext, setDbTimeout } from '../utils/context';

/**
 * Manifest of per-route database statement timeout budgets (in milliseconds),
 * derived from each route's latency budget.
 */
export const ROUTE_TIMEOUT_BUDGETS = {
  'GET /health': 2_000,
  'GET /health/ready': 2_000,
  'GET /folders': 3_000,
  'GET /folders/:address': 2_000,
  'GET /templates': 3_000,
  'GET /templates/:id': 2_000,
  'GET /portfolios/:address': 2_000,
  'GET /events': 5_000,
  'GET /events/:id': 2_000,
  'GET /changes': 5_000,
  'POST /upload': 10_000,
} as const;

export type RouteBudgetKey = keyof typeof ROUTE_TIMEOUT_BUDGETS;

/** In-memory counter of DB statement timeouts labelled by route. */
const timeoutMetrics = new Map<string, number>();

/** Record a database timeout occurrence for the given route label. */
export function recordDbTimeoutMetric(route: string): void {
  const label = route || 'unknown';
  timeoutMetrics.set(label, (timeoutMetrics.get(label) ?? 0) + 1);
}

/** Return a snapshot of recorded DB timeout counts labelled by route. */
export function getDbTimeoutMetrics(): Record<string, number> {
  return Object.fromEntries(timeoutMetrics.entries());
}

/** Reset DB timeout metrics (primarily for tests). */
export function resetDbTimeoutMetrics(): void {
  timeoutMetrics.clear();
}

/**
 * Middleware that attaches a per-route database statement timeout budget
 * (in milliseconds) to the current AsyncLocalStorage request context.
 *
 * Database helpers in `src/db/client.ts` read this budget to apply
 * `SET LOCAL statement_timeout` inside transactions or `query_timeout` on
 * individual queries (safe with PgBouncer transaction pooling).
 */
export function routeTimeout(dbTimeoutMs: number, routeLabel?: string): RequestHandler {
  if (!Number.isFinite(dbTimeoutMs) || dbTimeoutMs <= 0) {
    throw new RangeError(`dbTimeoutMs must be a positive finite number, got ${dbTimeoutMs}`);
  }
  const budgetMs = Math.floor(dbTimeoutMs);

  return (req: Request, _res: Response, next: NextFunction) => {
    const label = routeLabel ?? `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`;
    if (getContext()) {
      setDbTimeout(budgetMs, label);
      next();
      return;
    }
    runWithContext({ requestId: req.id, dbTimeoutMs: budgetMs, routeLabel: label }, () => {
      next();
    });
  };
}
