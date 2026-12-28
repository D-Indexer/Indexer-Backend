import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import {
  jsonBodyGuard,
  MAX_JSON_DEPTH,
  queryPollutionGuard,
  safeJsonReviver,
  validateJsonStructure,
} from '../middleware/bodyGuard';
import { HttpError } from '../http/errors';

function buildTestApp(queryOptions?: Parameters<typeof queryPollutionGuard>[0]) {
  const app = express();
  app.use(express.json({ reviver: safeJsonReviver }));
  app.use(jsonBodyGuard());
  app.use(queryPollutionGuard(queryOptions));

  app.post('/echo', (req, res) => {
    res.status(200).json({ body: req.body });
  });
  app.get('/search', (req, res) => {
    res.status(200).json({ query: req.query });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    const status = typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : 500;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Internal error' });
  });

  return app;
}

function buildNestedObject(depth: number): Record<string, unknown> {
  let obj: Record<string, unknown> = { leaf: true };
  for (let i = 1; i < depth; i++) {
    obj = { nested: obj };
  }
  return obj;
}

function buildNestedArray(depth: number): unknown {
  let arr: unknown = 'leaf';
  for (let i = 0; i < depth; i++) {
    arr = [arr];
  }
  return arr;
}

describe('bodyGuard & queryPollutionGuard (#366)', () => {
  it('rejects JSON nesting depth > 32 and allows depth <= 32', async () => {
    const app = buildTestApp();

    const okRes = await request(app)
      .post('/echo')
      .send(buildNestedObject(MAX_JSON_DEPTH));
    expect(okRes.status).toBe(200);

    const tooDeepObj = await request(app)
      .post('/echo')
      .send(buildNestedObject(MAX_JSON_DEPTH + 1));
    expect(tooDeepObj.status).toBe(400);
    expect(tooDeepObj.body.error).toMatch(/nesting depth/i);

    const tooDeepArr = await request(app)
      .post('/echo')
      .send({ data: buildNestedArray(MAX_JSON_DEPTH + 1) });
    expect(tooDeepArr.status).toBe(400);
  });

  it('rejects __proto__, constructor, and prototype keys in JSON bodies', async () => {
    const app = buildTestApp();

    const payloads = [
      '{"__proto__":{"polluted":true}}',
      '{"nested":{"constructor":{"prototype":{"polluted":true}}}}',
      '{"prototype":{"admin":true}}',
      '[{"a":{"__proto__":{"x":1}}}]',
    ];

    for (const raw of payloads) {
      const res = await request(app)
        .post('/echo')
        .set('Content-Type', 'application/json')
        .send(raw);
      expect(res.status).toBe(400);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(({} as Record<string, unknown>).admin).toBeUndefined();
    }
  });

  it('survives fuzz payloads with Object.prototype frozen', () => {
    // Freeze a fresh prototype check & verify Object.prototype is never mutated
    const beforeKeys = Object.getOwnPropertyNames(Object.prototype);
    Object.freeze(Object.prototype);

    const fuzzPayloads = [
      '{"__proto__":{"isAdmin":true}}',
      '{"a":{"b":{"constructor":{"prototype":{"pwned":1}}}}}',
      '{"x":[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]}',
      JSON.stringify(buildNestedObject(40)),
    ];

    for (const payload of fuzzPayloads) {
      expect(() => {
        const parsed = JSON.parse(payload, safeJsonReviver);
        validateJsonStructure(parsed, MAX_JSON_DEPTH, 1);
      }).toThrow(HttpError);
    }

    expect(Object.getOwnPropertyNames(Object.prototype)).toEqual(beforeKeys);
  });

  it('rejects duplicated query parameters by default (HPP guard)', async () => {
    const app = buildTestApp({ mode: 'reject', allowArrayParams: ['tag'] });

    const dup = await request(app).get('/search?limit=10&limit=9999');
    expect(dup.status).toBe(400);
    expect(dup.body.error).toMatch(/Duplicate query parameter/i);

    const allowed = await request(app).get('/search?tag=a&tag=b');
    expect(allowed.status).toBe(200);
    expect(allowed.body.query.tag).toEqual(['a', 'b']);
  });

  it('supports first-wins normalization mode for duplicated query parameters', async () => {
    const app = buildTestApp({ mode: 'first' });

    const res = await request(app).get('/search?limit=10&limit=9999');
    expect(res.status).toBe(200);
    expect(res.body.query.limit).toBe('10');
  });

  it('rejects prototype pollution attempts via query parameters', async () => {
    const app = buildTestApp();

    const res = await request(app).get('/search?constructor=evil');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Forbidden query parameter/i);
  });
});
