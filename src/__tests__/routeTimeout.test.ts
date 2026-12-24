import express from 'express';
import request from 'supertest';
import {
  getDbTimeoutMetrics,
  resetDbTimeoutMetrics,
  ROUTE_TIMEOUT_BUDGETS,
  routeTimeout,
} from '../middleware/routeTimeout';
import { errorHandler, isDbStatementTimeoutError } from '../middleware/errorHandler';
import { getDbTimeout, runWithContext } from '../utils/context';
import { queryWithRouteTimeout, withRouteTimeout } from '../db/client';

describe('per-route DB statement timeouts (#367)', () => {
  beforeEach(() => {
    resetDbTimeoutMetrics();
  });

  it('defines positive timeout budgets in ROUTE_TIMEOUT_BUDGETS', () => {
    for (const [route, budgetMs] of Object.entries(ROUTE_TIMEOUT_BUDGETS)) {
      expect(typeof route).toBe('string');
      expect(Number.isInteger(budgetMs)).toBe(true);
      expect(budgetMs).toBeGreaterThan(0);
    }
  });

  it('propagates routeTimeout(ms) through AsyncLocalStorage context', async () => {
    const app = express();
    app.get('/items', routeTimeout(1500, 'GET /items'), (_req, res) => {
      res.json({ timeout: getDbTimeout() });
    });

    const res = await request(app).get('/items');
    expect(res.status).toBe(200);
    expect(res.body.timeout).toBe(1500);
  });

  it('applies SET LOCAL statement_timeout inside withRouteTimeout', async () => {
    const queries: string[] = [];
    const fakeClient = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [], rowCount: 0 };
      }),
    };

    await runWithContext({ dbTimeoutMs: 2500, routeLabel: 'GET /folders/:address' }, async () => {
      await withRouteTimeout(fakeClient as never, async () => {
        await fakeClient.query('SELECT 1');
      });
    });

    expect(queries).toEqual(['SET LOCAL statement_timeout = 2500', 'SELECT 1']);
  });

  it('passes query_timeout via queryWithRouteTimeout when context has dbTimeoutMs', async () => {
    const fakeDb = {
      query: jest.fn(async () => ({ rows: [], rowCount: 0 })),
    };

    await runWithContext({ dbTimeoutMs: 1200 }, async () => {
      await queryWithRouteTimeout('SELECT $1::int', [42], fakeDb as never);
    });

    expect(fakeDb.query).toHaveBeenCalledWith({
      text: 'SELECT $1::int',
      values: [42],
      query_timeout: 1200,
    });
  });

  it('maps Postgres 57014 (query_canceled) and query_timeout errors to 503 with Retry-After and records route metrics', async () => {
    expect(isDbStatementTimeoutError({ code: '57014' })).toBe(true);
    expect(isDbStatementTimeoutError(new Error('Query read timeout'))).toBe(true);
    expect(isDbStatementTimeoutError(new Error('other error'))).toBe(false);

    const app = express();
    app.get('/slow', routeTimeout(500, 'GET /slow'), (_req, _res, next) => {
      const err = new Error('canceling statement due to statement timeout') as Error & { code: string };
      err.code = '57014';
      next(err);
    });
    app.get('/client-timeout', routeTimeout(500, 'GET /client-timeout'), (_req, _res, next) => {
      next(new Error('Query read timeout'));
    });
    app.use(errorHandler);

    const res1 = await request(app).get('/slow');
    expect(res1.status).toBe(503);
    expect(res1.headers['retry-after']).toBe('5');

    const res2 = await request(app).get('/client-timeout');
    expect(res2.status).toBe(503);
    expect(res2.headers['retry-after']).toBe('5');

    const metrics = getDbTimeoutMetrics();
    expect(metrics['GET /slow']).toBe(1);
    expect(metrics['GET /client-timeout']).toBe(1);
  });
});
