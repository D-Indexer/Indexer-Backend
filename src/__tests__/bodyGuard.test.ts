import http, { Server } from 'node:http';
import express, { ErrorRequestHandler } from 'express';
import {
  MAX_JSON_DEPTH,
  bodyGuard,
  createBodyGuard,
  findUnsafeJsonText,
  findUnsafeValue,
  jsonBodyErrorHandler,
  normalizeQueryString,
  verifyJsonBody,
} from '../middleware/bodyGuard';

function makeApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb', verify: verifyJsonBody }));
  app.use(jsonBodyErrorHandler);
  app.use(bodyGuard);

  app.post('/echo', (req, res) => {
    res.json({ ok: true, keys: Object.keys(req.body ?? {}) });
  });
  app.get('/query', (req, res) => {
    res.json({
      query: req.query,
      nullPrototype: Object.getPrototypeOf(req.query) === null,
    });
  });

  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    const status =
      typeof err === 'object' && err !== null && 'statusCode' in err && typeof err.statusCode === 'number'
        ? err.statusCode
        : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  };
  app.use(errorHandler);
  return app;
}

interface TestResponse {
  status: number;
  body: Record<string, unknown>;
}

let server: Server;
let baseUrl: string;

async function send(path: string, body?: string): Promise<TestResponse> {
  return new Promise<TestResponse>((resolve, reject) => {
    const req = http.request(
      `${baseUrl}${path}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers:
          body === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed: unknown = {};
          try {
            parsed = JSON.parse(data) as unknown;
          } catch {
            // Keep the raw text for non-JSON responses.
            parsed = { text: data };
          }
          resolve({ status: res.statusCode ?? 0, body: parsed as Record<string, unknown> });
        });
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function deepJson(depth: number): string {
  return '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
}

function isPolluted(): boolean {
  const prototype = Object.prototype as Record<string, unknown>;
  return prototype['polluted'] !== undefined || ({} as Record<string, unknown>)['polluted'] !== undefined;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

describe('body and query parsing guard', () => {
  beforeAll(async () => {
    // Jest gives every test file its own realm, so freezing here cannot affect
    // other suites. Any prototype write performed by a request then throws.
    Object.freeze(Object.prototype);
    server = http.createServer(makeApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Failed to bind the test server');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err === undefined ? resolve() : reject(err)));
    });
  });

  it('rejects 10,000-level nesting with 400 instead of overflowing the stack', async () => {
    const res = await send('/echo', deepJson(10_000));

    expect(res.status).toBe(400);
    expect(isPolluted()).toBe(false);
  });

  it.each([
    '{"__proto__":{"polluted":true},"safe":1}',
    '{"a":{"constructor":{"prototype":{"polluted":true}}}}',
    '[{"prototype":{"polluted":true}}]',
    '{"a":[1,{"__proto__":{"polluted":true}}]}',
    '{"\\u005f\\u005fproto__":{"polluted":true}}',
    '{"a":{"constructor":{"prototype":{"polluted":true}}},"b":1}',
  ])('rejects prototype-polluting body key %#', async (payload) => {
    const res = await send('/echo', payload);

    expect(res.status).toBe(400);
    expect(isPolluted()).toBe(false);
  });

  it('allows forbidden-looking words when they only appear as values', async () => {
    const res = await send('/echo', '{"note":"__proto__ constructor prototype"}');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, keys: ['note'] });
  });

  it('accepts nesting at the configured limit', async () => {
    const res = await send('/echo', deepJson(MAX_JSON_DEPTH));

    expect(res.status).toBe(200);
  });

  it('rejects duplicated scalar query parameters', async () => {
    const res = await send('/query?limit=1&limit=1000');

    expect(res.status).toBe(400);
  });

  it('rejects prototype-polluting query keys, including encoded ones', async () => {
    for (const query of [
      '?__proto__%5Bpolluted%5D=true',
      '?constructor%5Bprototype%5D%5Bpolluted%5D=true',
      '?%5f%5fproto%5f%5f=polluted',
      '?a.b.__proto__.polluted=1',
    ]) {
      const res = await send(`/query${query}`);
      expect(res.status).toBe(400);
    }
    expect(isPolluted()).toBe(false);
  });

  it('normalises benign queries to a flat null-prototype object', async () => {
    const res = await send('/query?limit=1&topics=a&topics=b');

    expect(res.status).toBe(200);
    expect(res.body['nullPrototype']).toBe(true);
    expect(res.body['query']).toEqual({ limit: '1', topics: ['a', 'b'] });
  });

  it('supports the first-wins policy for callers that opt into it', () => {
    const guard = createBodyGuard({ duplicatePolicy: 'first' });
    const req = { originalUrl: '/x?limit=1&limit=1000', body: {} } as express.Request;
    const next = jest.fn();

    guard(req, {} as express.Response, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.query).toEqual({ limit: '1' });
  });

  it('finds unsafe values iteratively without recursing', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 10_000; i++) deep = { a: deep };

    expect(findUnsafeValue(deep)).toBe(`JSON nesting exceeds ${MAX_JSON_DEPTH} levels`);
    expect(findUnsafeValue({ safe: { deeper: 1 } })).toBeNull();
    expect(findUnsafeValue({ constructor: { prototype: {} } })).toBe('Forbidden key "constructor"');
  });

  it('scans raw JSON keys without matching forbidden words in values', () => {
    expect(findUnsafeJsonText('{"note":"__proto__"}')).toBeNull();
    expect(findUnsafeJsonText(JSON.stringify({ a: '{"__proto__":1}' }))).toBeNull();
    expect(findUnsafeJsonText('{"__proto__":1}')?.message).toBe('forbidden key "__proto__"');
    expect(findUnsafeJsonText('{"a":{"b":['.repeat(40))?.message).toBe(
      `nesting exceeds ${MAX_JSON_DEPTH} levels`
    );
  });

  it('normalises encoded keys and rejects duplicate scalar keys', () => {
    expect(() => normalizeQueryString('a=1&a=2')).toThrow('Duplicate query parameter "a"');
    expect(() => normalizeQueryString('constructor%5Bprototype%5D%5Bx%5D=1')).toThrow(
      'Forbidden query parameter'
    );
    expect(normalizeQueryString('topics=a&topics=b')).toEqual({ topics: ['a', 'b'] });
  });

  it('treats verify errors as client errors', () => {
    expect(() => verifyJsonBody({} as never, {} as never, Buffer.from('{"__proto__":1}'), 'utf8')).toThrow(
      'Unsafe JSON: forbidden key "__proto__"'
    );
  });

  it('fuzzes crafted bodies and queries without 500s or pollution', async () => {
    const nextRandom = mulberry32(0x366);
    const rawKeys = ['a', 'safe', '__proto__', 'constructor', 'prototype'];
    const queries = ['', '?safe=1', '?limit=1&limit=1000', '?__proto__%5Bx%5D=1', '?topics=a&topics=b'];
    const caseCount = Number.parseInt(process.env['BODY_GUARD_FUZZ_CASES'] ?? '200', 10);

    for (let i = 0; i < caseCount; i++) {
      const key = rawKeys[Math.floor(nextRandom() * rawKeys.length)] ?? 'a';
      const depth = 1 + Math.floor(nextRandom() * (MAX_JSON_DEPTH + 6));
      const queryIndex = Math.floor(nextRandom() * queries.length);
      const query = queries[queryIndex] ?? '';
      const forbidden = key !== 'a' && key !== 'safe';
      const expectedBad =
        forbidden || depth > MAX_JSON_DEPTH || query.startsWith('?limit') || query.startsWith('?__proto__');

      const payload = '{"'.concat(key, '":').repeat(depth).concat('1', '}'.repeat(depth));
      const res = await send(`/echo${query}`, payload);

      expect([200, 400]).toContain(res.status);
      expect(res.status).toBe(expectedBad ? 400 : 200);
      expect(isPolluted()).toBe(false);
    }
  });
});
