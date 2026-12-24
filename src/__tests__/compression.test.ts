import express from 'express';
import request from 'supertest';
import { compressionMiddleware, negotiateEncoding } from '../middleware/compression';

function buildTestApp(enabled = true) {
  const app = express();
  app.use(compressionMiddleware({ enabled }));

  app.get('/large', (_req, res) => {
    res.setHeader('ETag', '"abc123strong"');
    res.json({ data: 'x'.repeat(2048) });
  });

  app.get('/small', (_req, res) => {
    res.setHeader('ETag', '"small123"');
    res.json({ ok: true });
  });

  app.get('/events', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(`data: ${'e'.repeat(2048)}\n\n`);
    res.end();
  });

  app.get('/image', (_req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.send(Buffer.alloc(2048, 0x89));
  });

  return app;
}

describe('compression middleware', () => {
  it('negotiates br over gzip and respects q-values', () => {
    expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
    expect(negotiateEncoding('gzip, deflate')).toBe('gzip');
    expect(negotiateEncoding('br;q=0.5, gzip;q=0.9')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip;q=1')).toBe('gzip');
    expect(negotiateEncoding('identity')).toBeNull();
    expect(negotiateEncoding(undefined)).toBeNull();
  });

  it('compresses responses >= 1 KB with Brotli and weakens strong ETags', async () => {
    const app = buildTestApp(true);
    const res = await request(app)
      .get('/large')
      .set('Accept-Encoding', 'br, gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('br');
    expect(res.headers['vary']).toContain('Accept-Encoding');
    expect(res.headers['etag']).toBe('W/"abc123strong"');
    expect(res.body).toEqual({ data: 'x'.repeat(2048) });
  });

  it('falls back to gzip when Brotli is not accepted', async () => {
    const app = buildTestApp(true);
    const res = await request(app)
      .get('/large')
      .set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.headers['vary']).toContain('Accept-Encoding');
    expect(res.headers['etag']).toBe('W/"abc123strong"');
    expect(res.body).toEqual({ data: 'x'.repeat(2048) });
  });

  it('skips compression for responses below the 1 KB threshold', async () => {
    const app = buildTestApp(true);
    const res = await request(app)
      .get('/small')
      .set('Accept-Encoding', 'br, gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['etag']).toBe('"small123"');
    expect(res.body).toEqual({ ok: true });
  });

  it('passes through text/event-stream (SSE) without compression', async () => {
    const app = buildTestApp(true);
    const res = await request(app)
      .get('/events')
      .set('Accept-Encoding', 'br, gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.text).toContain(`data: ${'e'.repeat(2048)}`);
  });

  it('skips compression for already-compressed media types', async () => {
    const app = buildTestApp(true);
    const res = await request(app)
      .get('/image')
      .set('Accept-Encoding', 'br, gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
  });

  it('does not compress when disabled', async () => {
    const app = buildTestApp(false);
    const res = await request(app)
      .get('/large')
      .set('Accept-Encoding', 'br, gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['etag']).toBe('"abc123strong"');
  });
});
