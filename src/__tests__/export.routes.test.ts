import express from 'express';
import http from 'node:http';
import request from 'supertest';
import {
  createExportRoutes,
  escapeCsvCell,
  negotiateExportFormat,
} from '../routes/export.routes';

interface MockClientOptions {
  batches: Array<Array<Record<string, unknown>>>;
  indexedLedger?: string;
  fetchDelayMs?: number;
}

function createMockDb(options: MockClientOptions) {
  const queries: string[] = [];
  const released: Array<{ destroy?: boolean }> = [];

  const db = {
    connect: jest.fn(async () => {
      let batchIndex = 0;
      return {
        query: jest.fn(async (sql: string) => {
          queries.push(sql);
          if (sql.startsWith('SELECT value FROM indexer_state')) {
            return { rows: [{ value: options.indexedLedger ?? '12345' }] };
          }
          if (sql.startsWith('FETCH')) {
            if (options.fetchDelayMs) {
              await new Promise((resolve) => setTimeout(resolve, options.fetchDelayMs));
            }
            const rows = options.batches[batchIndex] ?? [];
            batchIndex += 1;
            return { rows };
          }
          return { rows: [] };
        }),
        release: jest.fn((destroy?: boolean) => {
          released.push({ destroy });
        }),
      };
    }),
  };

  return { db, queries, released };
}

function buildApp(db: { connect: jest.Mock }, batchSize = 2) {
  const app = express();
  app.use('/exports', createExportRoutes({ db: db as never, batchSize }));
  return app;
}

describe('GET /exports/:resource (#362)', () => {
  describe('helpers', () => {
    it('escapes CSV cells according to RFC 4180', () => {
      expect(escapeCsvCell('plain')).toBe('plain');
      expect(escapeCsvCell('a,b')).toBe('"a,b"');
      expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
      expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');
      expect(escapeCsvCell(null)).toBe('');
    });

    it('negotiates NDJSON and CSV from Accept header', () => {
      expect(negotiateExportFormat(undefined)).toBe('ndjson');
      expect(negotiateExportFormat('*/*')).toBe('ndjson');
      expect(negotiateExportFormat('application/x-ndjson')).toBe('ndjson');
      expect(negotiateExportFormat('text/csv')).toBe('csv');
      expect(negotiateExportFormat('application/xml')).toBeNull();
    });
  });

  it('streams folders as NDJSON inside a REPEATABLE READ cursor with X-Indexed-Ledger', async () => {
    const { db, queries, released } = createMockDb({
      indexedLedger: '998877',
      batches: [
        [
          {
            owner: 'GAAA',
            name: 'alice',
            template_id: '1',
            claimed_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-02T00:00:00.000Z',
          },
        ],
        [],
      ],
    });

    const app = buildApp(db);
    const res = await request(app)
      .get('/exports/folders')
      .set('Accept', 'application/x-ndjson');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    expect(res.headers['x-indexed-ledger']).toBe('998877');

    const lines = res.text.trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ owner: 'GAAA', name: 'alice' });

    expect(queries[0]).toContain('REPEATABLE READ');
    expect(queries.some((q) => q.startsWith('DECLARE export_cursor NO SCROLL CURSOR FOR'))).toBe(true);
    expect(queries.some((q) => q.startsWith('FETCH'))).toBe(true);
    expect(queries.includes('ROLLBACK')).toBe(true);
    expect(released).toHaveLength(1);
  });

  it('streams templates as CSV with header row and proper escaping', async () => {
    const { db } = createMockDb({
      indexedLedger: '42',
      batches: [
        [
          {
            id: '1',
            metadata_uri: 'ipfs://cid,with,commas',
            creator: 'GAAA',
            registered_at: '2026-01-01T00:00:00.000Z',
          },
        ],
        [],
      ],
    });

    const app = buildApp(db);
    const res = await request(app)
      .get('/exports/templates')
      .set('Accept', 'text/csv');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['x-indexed-ledger']).toBe('42');

    const lines = res.text.trim().split('\n');
    expect(lines[0]).toBe('id,metadata_uri,creator,registered_at');
    expect(lines[1]).toBe('1,"ipfs://cid,with,commas",GAAA,2026-01-01T00:00:00.000Z');
  });

  it('returns 404 for unknown resource and 406 for unsupported Accept header', async () => {
    const { db } = createMockDb({ batches: [[]] });
    const app = buildApp(db);

    const unknownRes = await request(app).get('/exports/unknown');
    expect(unknownRes.status).toBe(404);

    const badAccept = await request(app)
      .get('/exports/folders')
      .set('Accept', 'application/xml');
    expect(badAccept.status).toBe(406);
  });

  it('enforces per-client concurrency limit of 1 (returns 429 for concurrent export)', async () => {
    const { db } = createMockDb({
      fetchDelayMs: 60,
      batches: [
        [{ owner: 'GAAA', name: 'a', template_id: '1', claimed_at: '2026-01-01', updated_at: '2026-01-01' }],
        [],
      ],
    });
    const app = buildApp(db);

    const first = request(app)
      .get('/exports/folders')
      .set('X-Api-Key', 'client-1')
      .set('Accept', 'application/x-ndjson');

    await new Promise((resolve) => setTimeout(resolve, 15));

    const second = await request(app)
      .get('/exports/folders')
      .set('X-Api-Key', 'client-1')
      .set('Accept', 'application/x-ndjson');

    expect(second.status).toBe(429);
    expect(second.headers['retry-after']).toBeDefined();

    const firstRes = await first;
    expect(firstRes.status).toBe(200);
  });

  it('handles slow consumers with backpressure and aborts DB cursor on mid-stream disconnect', async () => {
    const batches = Array.from({ length: 20 }, (_, i) => [
      {
        id: String(i + 1),
        metadata_uri: `ipfs://template-${i + 1}`,
        creator: 'GAAA',
        registered_at: '2026-01-01T00:00:00.000Z',
      },
    ]);
    batches.push([]);

    const { db, released } = createMockDb({
      batches,
      fetchDelayMs: 10,
    });
    const app = buildApp(db, 1);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address() as { port: number };

    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: '/exports/templates',
            headers: { Accept: 'application/x-ndjson' },
          },
          (res) => {
            res.once('data', () => {
              // Simulate slow consumer then abrupt mid-stream disconnect
              res.pause();
              setTimeout(() => {
                req.destroy();
                resolve();
              }, 20);
            });
          },
        );
        req.on('error', () => resolve());
        req.setTimeout(5000, () => reject(new Error('timeout')));
      });

      // Allow server close handler to run cleanup
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(released.length).toBeGreaterThanOrEqual(1);
      expect(released[0].destroy).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
