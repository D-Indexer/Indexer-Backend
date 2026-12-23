import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../app';
import { fakeDeps, type FakeDeps } from './appFixture';
import { OWNER } from './eventFixtures';

const started: FakeDeps[] = [];

function start(env: NodeJS.ProcessEnv = {}): { app: Express; deps: FakeDeps } {
  const deps = fakeDeps(env);
  started.push(deps);
  return { app: createApp(deps), deps };
}

// Ends the event-loop monitor each app starts.
afterEach(() => {
  for (const deps of started.splice(0)) deps.lifecycle.begin();
});

describe('createApp', () => {
  it('serves GET /', async () => {
    const res = await request(start().app).get('/');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'D-Indexer-Backend', status: 'ok', docs: '/health' });
  });

  it('serves GET /health/live without touching a dependency', async () => {
    const { app, deps } = start();

    const res = await request(app).get('/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(deps.db.query).not.toHaveBeenCalled();
  });

  it('answers an unknown route with 404', async () => {
    const res = await request(start().app).get('/does-not-exist').set('x-request-id', 'req-1');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Route not found', path: '/does-not-exist', requestId: 'req-1' });
  });

  it('serves the read routes from the injected services', async () => {
    const { app, deps } = start();

    expect((await request(app).get('/templates')).status).toBe(200);
    expect((await request(app).get(`/folders/${OWNER}`)).status).toBe(404);
    expect((await request(app).get(`/portfolios/${OWNER}`)).status).toBe(404);

    expect(deps.services.templates.listTemplates).toHaveBeenCalledTimes(1);
    expect(deps.services.folders.getFolderByAddress).toHaveBeenCalledTimes(1);
    expect(deps.services.portfolios.getPortfolio).toHaveBeenCalledTimes(1);
  });

  it('answers 500, without details, and reports the error when a service fails', async () => {
    const deps = fakeDeps();
    started.push(deps);
    const captureError = jest.fn();
    deps.services.templates.listTemplates.mockRejectedValue(new Error('secret detail'));

    const res = await request(createApp({ ...deps, errorReporter: { captureError } })).get('/templates');

    expect(res.status).toBe(500);
    expect(res.text).not.toContain('secret detail');
    expect(captureError).toHaveBeenCalledTimes(1);
  });

  it('gates uploads behind the feature flag', async () => {
    const { app, deps } = start();
    jest.mocked(deps.featureFlags.isEnabled).mockResolvedValue(false);

    const res = await request(app).post('/upload');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ feature: 'uploads' });
  });

  it('sheds load when the injected pool is saturated, but keeps probes alive', async () => {
    const { app, deps } = start({ DB_POOL_SHED_THRESHOLD: '5' });
    Object.assign(deps.db, { waitingCount: 6 });

    expect((await request(app).get('/templates')).status).toBe(503);
    expect((await request(app).get('/health/live')).status).toBe(200);
  });

  it('marks responses Connection: close once shutdown starts', async () => {
    const { app, deps } = start();
    deps.lifecycle.begin();

    expect((await request(app).get('/')).headers['connection']).toBe('close');
  });
});

describe('two apps in one process', () => {
  it('use their own configuration', async () => {
    const first = start({ CORS_ORIGIN: 'https://a.example', TRUST_PROXY: '1' });
    const second = start({ CORS_ORIGIN: 'https://b.example' });

    for (const [{ app }, allowed] of [
      [first, true],
      [second, false],
    ] as const) {
      const res = await request(app).get('/').set('Origin', 'https://a.example');
      expect(res.headers['access-control-allow-origin']).toBe(allowed ? 'https://a.example' : undefined);
    }
    expect(first.app.get('trust proxy')).toBe(1);
    expect(second.app.get('trust proxy')).toBe(false);
  });

  it('use their own dependencies', async () => {
    const first = start();
    const second = start();
    first.deps.services.templates.listTemplates.mockRejectedValue(new Error('down'));

    expect((await request(first.app).get('/templates')).status).toBe(500);
    expect((await request(second.app).get('/templates')).status).toBe(200);
  });

  it('do not share shutdown state', async () => {
    const first = start();
    const second = start();
    first.deps.lifecycle.begin();

    // supertest asks for `Connection: close` unless told otherwise.
    const ready = (app: Express) => request(app).get('/health/ready').set('Connection', 'keep-alive');
    const draining = await ready(first.app);
    expect(draining.status).toBe(503);
    expect(draining.headers['connection']).toBe('close');

    const serving = await ready(second.app);
    expect(serving.status).toBe(200);
    expect(serving.headers['connection']).not.toBe('close');
  });

  it('do not share the readiness cache', async () => {
    const first = start();
    const second = start();
    second.deps.services.ipfs.checkReachable.mockRejectedValue(new Error('down'));

    expect((await request(first.app).get('/health/ready')).status).toBe(200);
    expect((await request(second.app).get('/health/ready')).status).toBe(503);
  });

  it('do not share upload slots', async () => {
    const first = start({ UPLOAD_MAX_CONCURRENT: '1' });
    const second = start({ UPLOAD_MAX_CONCURRENT: '1' });
    let release: (cid: string) => void = () => undefined;
    const pinning = new Promise<void>((started) => {
      first.deps.services.ipfs.pinFile.mockImplementation(() => {
        started();
        return new Promise((resolve) => {
          release = resolve;
        });
      });
    });
    second.deps.services.ipfs.pinFile.mockResolvedValue('QmSecond');
    const pdf = Buffer.from(
      '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n'
    );
    const server = first.app.listen(0, '127.0.0.1');
    const upload = (target: Parameters<typeof request>[0]) =>
      request(target)
        .post('/upload')
        .attach('file', pdf, { filename: 'a.pdf', contentType: 'application/pdf' });

    try {
      const pending = upload(server).then((res) => res);
      await pinning;

      expect((await upload(server)).status).toBe(503);
      expect((await upload(second.app)).body).toEqual({ cid: 'QmSecond' });

      release('QmFirst');
      expect((await pending).body).toEqual({ cid: 'QmFirst' });
    } finally {
      server.close();
    }
  });
});
