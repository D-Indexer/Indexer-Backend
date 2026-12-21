import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { NextFunction, Request, Response } from 'express';
import { getByAddress, getByName } from '../controllers/folder.controller';
import { cache } from '../cache';
import pool from '../db/client';
import { HttpError } from '../http/errors';

jest.mock('../db/client', () => ({ query: jest.fn() }));
jest.mock('../config/env', () => ({
  getEnv: () => ({ API_CACHE_MAX_AGE_S: 5, API_CACHE_SWR_S: 30 }),
}));
jest.mock('../validation/schemas', () => {
  const { z } = jest.requireActual('zod');
  return {
    stellarAddressSchema: z.string(),
    folderNameSchema: z.string(),
    atLedgerQuerySchema: z.coerce.number(),
  };
});

// supertest ships no type declarations.
const request = jest.requireActual('supertest');

const mockQuery = pool.query as jest.Mock;
type TestResponse = { status: number; body: unknown };

const BURST = 1000;
const BATCH = 50;
/** The burst takes about a second; leave room for a busy CI machine. */
const BURST_TIMEOUT_MS = 30_000;
const at = new Date('2026-11-09T22:17:47Z');
const row = { owner: 'GABC', name: 'alice', template_id: '1', claimed_at: at, updated_at: at };

describe('burst of identical folder reads', () => {
  let server: Server;
  let baseUrl: string;
  let arrived = 0;
  let onAllArrived: () => void = () => undefined;
  let expected = 0;

  /** Resolves once `count` requests have reached the controller. */
  function arrivals(count: number): Promise<void> {
    arrived = 0;
    expected = count;
    return new Promise((resolve) => {
      onAllArrived = resolve;
    });
  }

  beforeAll((done) => {
    const app = express();
    app.use((req, res, next) => {
      res.locals['network'] = req.header('x-stellar-network');
      next();
      arrived += 1;
      if (arrived === expected) onAllArrived();
    });
    app.get('/folders/name/:name', getByName);
    app.get('/folders/:address', getByAddress);
    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      res.status(err instanceof HttpError ? err.statusCode : 500).json({ error: String(err) });
    });
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  beforeEach(() => {
    mockQuery.mockReset();
    cache.flush();
    cache.resetStats();
  });

  it.each(['/folders/GABC', '/folders/name/alice'])(
    `answers ${BURST} concurrent requests for %s with one query`,
    async (path) => {
      let release: (result: unknown) => void = () => undefined;
      mockQuery.mockReturnValue(new Promise((resolve) => (release = resolve)));

      // Open connections in batches the OS accept queue can hold. The query stays
      // pending meanwhile, so all requests are still in flight at the same time.
      const responses: Promise<TestResponse>[] = [];
      while (responses.length < BURST) {
        const batchArrived = arrivals(BATCH);
        for (let i = 0; i < BATCH; i++) {
          responses.push(
            request(baseUrl)
              .get(path)
              .then((response: TestResponse) => response)
          );
        }
        await batchArrived;
      }
      release({ rows: [row] });

      for (const response of await Promise.all(responses)) {
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ owner: 'GABC', name: 'alice', templateId: 1 });
      }
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(cache.stats().coalesced).toBe(BURST - 1);
    },
    BURST_TIMEOUT_MS
  );

  it('does not share a query between networks or ledgers', async () => {
    let release: (result: unknown) => void = () => undefined;
    mockQuery.mockReturnValue(new Promise((resolve) => (release = resolve)));

    const allArrived = arrivals(3);
    const responses = Promise.all([
      request(baseUrl).get('/folders/GABC').set('x-stellar-network', 'testnet'),
      request(baseUrl).get('/folders/GABC').set('x-stellar-network', 'mainnet'),
      request(baseUrl).get('/folders/GABC?atLedger=5').set('x-stellar-network', 'mainnet'),
    ]);
    await allArrived;
    release({ rows: [row] });

    expect((await responses).map((response: TestResponse) => response.status)).toEqual([200, 200, 200]);
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('queries again once the burst is over, so nothing stale is served', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await request(baseUrl).get('/folders/GABC').expect(404);
    mockQuery.mockResolvedValue({ rows: [row] });
    await request(baseUrl).get('/folders/GABC').expect(200);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });
});
