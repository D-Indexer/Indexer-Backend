import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRpcClient, LedgerRangeError, redactUrl, RpcError } from '../indexer/rpc';
import {
  createDispatcherRegistry,
  getPoolMetrics,
  resetDispatchersForTests,
  type DispatcherRegistry,
} from '../http/dispatchers';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const ok = { jsonrpc: '2.0', id: 1, result: { events: [], cursor: 'c', latestLedger: 10, oldestLedger: 1 } };
const params = { contractId: 'C', limit: 10, startLedger: 5 };

function client(fetchImpl: jest.Mock) {
  return createRpcClient({
    url: 'https://rpc.example/v1?apikey=secret',
    timeoutMs: 1000,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleep: async () => undefined,
  });
}

describe('rpc client', () => {
  it('sends one filter for multiple contracts', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse(ok));
    await client(fetchImpl).getEvents({ contractIds: ['CONE', 'CTWO'], limit: 50, cursor: 'cur' });
    const body = JSON.parse(fetchImpl.mock.calls[0]?.[1].body);
    expect(body.params.filters).toEqual([{ type: 'contract', contractIds: ['CONE', 'CTWO'] }]);
  });
  it('sends a contract-filtered getEvents request', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse(ok));
    await client(fetchImpl).getEvents({ contractId: 'CABC', limit: 50, cursor: 'cur' });

    const body = JSON.parse(fetchImpl.mock.calls[0]?.[1].body);
    expect(body.method).toBe('getEvents');
    expect(body.params).toEqual({
      filters: [{ type: 'contract', contractIds: ['CABC'] }],
      pagination: { cursor: 'cur', limit: 50 },
    });
  });

  it('retries transient HTTP failures with backoff', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValueOnce(jsonResponse({}, 429))
      .mockResolvedValueOnce(jsonResponse(ok));

    await expect(client(fetchImpl).getEvents(params)).resolves.toMatchObject({ cursor: 'c' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('retries network errors and gives up after maxAttempts', async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new TypeError('fetch failed'));

    await expect(client(fetchImpl).getEvents(params)).rejects.toBeInstanceOf(RpcError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not retry invalid-request errors', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(jsonResponse({ error: { code: -32602, message: 'startLedger must be positive' } }));

    await expect(client(fetchImpl).getEvents(params)).rejects.toThrow('startLedger must be positive');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('parses the retained ledger range from out-of-range errors', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      jsonResponse({
        error: { code: -32600, message: 'startLedger must be within the ledger range: 5533280 - 5654239' },
      })
    );

    const err = await client(fetchImpl)
      .getEvents(params)
      .catch((e) => e);
    expect(err).toBeInstanceOf(LedgerRangeError);
    expect(err).toMatchObject({ oldestLedger: 5533280, latestLedger: 5654239 });
  });

  it('sends configured headers on every request and keeps them out of errors', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({}, 500));
    const rpc = createRpcClient({
      url: 'https://rpc.example/v1',
      timeoutMs: 1000,
      headers: { Authorization: 'Bearer super-secret-token', 'X-Api-Key': 'key-123' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    const err = await rpc.getEvents(params).catch((e) => e);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    for (const call of fetchImpl.mock.calls) {
      expect(call[1].headers).toMatchObject({
        'content-type': 'application/json',
        Authorization: 'Bearer super-secret-token',
        'X-Api-Key': 'key-123',
      });
    }
    expect(err.message).not.toContain('super-secret-token');
    expect(err.message).not.toContain('key-123');
  });

  it('never puts credentials or query strings in error messages', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(jsonResponse({}, 500));
    const err = await client(fetchImpl)
      .getEvents(params)
      .catch((e) => e);

    expect(err.message).toContain('https://rpc.example/v1');
    expect(err.message).not.toContain('secret');
    expect(redactUrl('https://user:pw@host/path?key=1')).toBe('https://host/path');
  });
});

describe('rpc dispatcher isolation and pool metrics', () => {
  let rpcServer: Server;
  let webhookServer: Server;
  let rpcUrl: string;
  let webhookUrl: string;
  let registry: DispatcherRegistry;

  beforeAll(async () => {
    rpcServer = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok));
      });
    });
    webhookServer = createServer((req, res) => {
      req.resume();
      // Slow receiver: never responds quickly, saturating the webhook pool.
      req.on('end', () => {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(204);
            res.end();
          }
        }, 5_000);
      });
    });
    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', resolve));
    rpcUrl = `http://127.0.0.1:${(rpcServer.address() as AddressInfo).port}/v1`;
    webhookUrl = `http://127.0.0.1:${(webhookServer.address() as AddressInfo).port}/hook`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
  });

  beforeEach(() => {
    resetDispatchersForTests();
    registry = createDispatcherRegistry({
      rpc: { connections: 4, pipelining: 1, keepAliveTimeout: 10_000, headersTimeout: 5_000, bodyTimeout: 5_000 },
      webhook: { connections: 2, pipelining: 1, keepAliveTimeout: 10_000, headersTimeout: 5_000, bodyTimeout: 5_000 },
    });
  });

  afterEach(() => {
    registry.close();
    resetDispatchersForTests();
  });

  it('keeps rpc latency low while the webhook dispatcher is saturated', async () => {
    const webhookDispatcher = registry.get('webhook');
    const rpcDispatcher = registry.get('rpc');

    // Saturate the webhook dispatcher with many slow receivers.
    const slowRequests = Array.from({ length: 20 }, () =>
      fetch(webhookUrl, { method: 'POST', body: '{}', dispatcher: webhookDispatcher } as RequestInit).catch(
        () => undefined
      )
    );

    const rpc = createRpcClient({
      url: rpcUrl,
      timeoutMs: 2000,
      fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
        fetch(input, { ...init, dispatcher: rpcDispatcher } as RequestInit)) as unknown as typeof fetch,
      sleep: async () => undefined,
    });

    const started = Date.now();
    await rpc.getEvents(params);
    const elapsed = Date.now() - started;

    // RPC must not be blocked behind the saturated webhook pool.
    expect(elapsed).toBeLessThan(1000);

    // Clean up the in-flight slow webhook requests.
    await Promise.race([Promise.allSettled(slowRequests), new Promise((r) => setTimeout(r, 50))]);
  });

  it('reports pool metrics per upstream', async () => {
    const rpcDispatcher = registry.get('rpc');
    const webhookDispatcher = registry.get('webhook');

    await fetch(rpcUrl, {
      method: 'POST',
      body: JSON.stringify(ok),
      dispatcher: rpcDispatcher,
    } as RequestInit);

    const metrics = getPoolMetrics(registry);
    expect(metrics).toHaveProperty('rpc');
    expect(metrics).toHaveProperty('webhook');
    for (const key of ['rpc', 'webhook'] as const) {
      expect(metrics[key]).toEqual(
        expect.objectContaining({
          connected: expect.any(Number),
          pending: expect.any(Number),
          running: expect.any(Number),
        })
      );
    }
    expect(metrics.rpc.connected).toBeGreaterThanOrEqual(0);
    expect(metrics.webhook.pending).toBeGreaterThanOrEqual(0);
    void webhookDispatcher;
  });
});
