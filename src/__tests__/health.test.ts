import express from 'express';
import request from 'supertest';
import { getEnv } from '../config/env';
import { createHealthRoutes } from '../routes/health.routes';
import { createLifecycle } from '../shutdown';

function state(rows: Record<string, string>) {
  return { rows: Object.entries(rows).map(([key, value]) => ({ key, value })) };
}

function healthApp() {
  const query = jest.fn().mockResolvedValue(state({}));
  const checkReachable = jest.fn().mockResolvedValue(undefined);
  const lifecycle = createLifecycle();
  const app = express();
  app.use(
    '/health',
    createHealthRoutes({ db: { query }, ipfs: { checkReachable }, lifecycle, env: getEnv() })
  );
  return { app, query, checkReachable, lifecycle };
}

describe('GET /health', () => {
  it('reports a fresh indexer', async () => {
    const { app, query } = healthApp();
    query.mockResolvedValue(
      state({ status: 'ok', last_ledger: '5647878', last_success_at: new Date().toISOString() })
    );

    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      indexer: { status: 'ok', stale: false, lastLedger: 5647878 },
    });
  });

  it('flags a stalled indexer and surfaces its last error', async () => {
    const { app, query } = healthApp();
    query.mockResolvedValue(
      state({ status: 'retention_gap', last_success_at: '2020-01-01T00:00:00Z', last_error: 'gap' })
    );

    const res = await request(app).get('/health');

    expect(res.body).toMatchObject({
      indexer: { status: 'retention_gap', stale: true, lastError: 'gap' },
    });
  });

  it('returns 503 when the database is unreachable', async () => {
    const { app, query } = healthApp();
    query.mockRejectedValue(new Error('down'));

    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'degraded', db: 'unreachable' });
  });

  it('returns 503 while shutting down', async () => {
    const { app, lifecycle } = healthApp();
    lifecycle.begin();

    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'shutting_down' });
  });
});

describe('GET /health/live', () => {
  it('answers without touching any dependency, even while shutting down', async () => {
    const { app, query, checkReachable, lifecycle } = healthApp();
    lifecycle.begin();

    expect((await request(app).get('/health/live')).status).toBe(200);
    expect(query).not.toHaveBeenCalled();
    expect(checkReachable).not.toHaveBeenCalled();
  });
});

describe('GET /health/ready', () => {
  it('is ready when Postgres and Kubo answer, and caches the result', async () => {
    const { app, query } = healthApp();

    const res = await request(app).get('/health/ready');
    await request(app).get('/health/ready');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dependencies: { db: { status: 'ok' }, ipfs: { status: 'ok' } } });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('is not ready when Kubo is unreachable', async () => {
    const { app, checkReachable } = healthApp();
    checkReachable.mockRejectedValue(new Error('down'));

    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'degraded', dependencies: { ipfs: { status: 'unreachable' } } });
  });

  it('is not ready while shutting down, without probing dependencies', async () => {
    const { app, query, lifecycle } = healthApp();
    lifecycle.begin();

    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.headers['connection']).toBe('close');
    expect(query).not.toHaveBeenCalled();
  });
});
