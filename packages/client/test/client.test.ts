/**
 * Smoke test: the built client against a running HTTP server. The server checks
 * every success response against the contract's own Zod schemas before sending it.
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { ApiError, createClient, paginate, unwrap, uploadFile, type DIndexerClient } from '@d-indexer/client';
import contract from '../../../src/openapi/contract.js';

// The backend is CommonJS, so its exports arrive as the default import.
const { schemas } = contract;

const OWNER = 'GAPAMTTVHB7RZ5DQHEINZN3GQYRCXXWNCQNQSY5YAU6RKQUYX2QJT2CM';
const AT = '2026-11-09T22:22:27.000Z';

const folder = (n: number) => ({
  owner: OWNER,
  name: `f${n}.folder`,
  templateId: null,
  claimedAt: AT,
  updatedAt: AT,
});

const requested: string[] = [];
let uploaded = '';

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req-1', ...headers });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url ?? '/', 'http://localhost');
  requested.push(`${req.method} ${req.url}`);

  if (url.pathname === '/folders') {
    // Five folders, two per page. The cursor is the index of the next one.
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const items = [0, 1, 2, 3, 4].slice(start, start + 2).map(folder);
    return send(
      200,
      schemas.folderPage.parse({ items, nextCursor: start + 2 < 5 ? String(start + 2) : null })
    );
  }
  if (url.pathname === `/folders/${OWNER}`) return send(200, schemas.folder.parse(folder(0)));
  if (url.pathname === `/portfolios/${OWNER}/versions`) {
    const versions = [{ version: 1, ipfsCid: null, templateId: 1, ledger: 7, at: AT }];
    return send(200, schemas.portfolioVersionPage.parse({ versions, nextCursor: null }));
  }
  if (url.pathname === '/templates') return send(503, { error: 'Overloaded' }, { 'retry-after': '3' });
  if (url.pathname === '/templates/1') {
    res.writeHead(502, { 'content-type': 'text/html' });
    return void res.end('<h1>Bad gateway</h1>');
  }
  if (url.pathname === '/upload') {
    for await (const chunk of req) uploaded += String(chunk);
    return send(201, schemas.upload.parse({ cid: 'bafy', size: 5 }));
  }
  return send(404, schemas.error.parse({ error: 'Folder not found', requestId: 'req-1' }));
}

let server: Server;
let client: DIndexerClient;

before(async () => {
  server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      res.writeHead(500);
      res.end(JSON.stringify({ error: String(err) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  client = createClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
});

after(() => {
  server.closeAllConnections();
  server.close();
});

test('returns typed data and sends path and query parameters', async () => {
  const result = await unwrap(
    client.GET('/folders/{address}', { params: { path: { address: OWNER }, query: { atLedger: 42 } } })
  );
  assert.equal(result.name, 'f0.folder');
  assert.equal(result.templateId, null);
  assert.equal(requested.at(-1), `GET /folders/${OWNER}?atLedger=42`);
});

test('throws a typed ApiError for error responses', async () => {
  const request = unwrap(client.GET('/folders/name/{name}', { params: { path: { name: 'none' } } }));
  await assert.rejects(request, (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 404);
    assert.equal(err.message, 'Folder not found');
    assert.equal(err.requestId, 'req-1');
    assert.equal(err.retryAfter, null);
    return true;
  });
});

test('exposes Retry-After and survives a non-JSON error', async () => {
  await assert.rejects(unwrap(client.GET('/templates')), { status: 503, retryAfter: 3 });
  await assert.rejects(unwrap(client.GET('/templates/{id}', { params: { path: { id: 1 } } })), {
    name: 'ApiError',
    status: 502,
    message: 'Request failed with status 502',
  });
});

test('paginate yields every item once and stops at the last page', async () => {
  requested.length = 0;
  const names: string[] = [];
  for await (const item of paginate((page) =>
    unwrap(client.GET('/folders', { params: { query: { limit: 2, ...page } } }))
  )) {
    names.push(item.name);
  }
  assert.deepEqual(names, ['f0.folder', 'f1.folder', 'f2.folder', 'f3.folder', 'f4.folder']);
  assert.equal(requested.length, 3);
});

test('paginate requests pages lazily and supports version lists', async () => {
  requested.length = 0;
  const folders = paginate((page) => unwrap(client.GET('/folders', { params: { query: page } })));
  await folders.next();
  await folders.next();
  assert.equal(requested.length, 1);

  const params = { path: { address: OWNER } };
  const ledgers: number[] = [];
  for await (const version of paginate((page) =>
    unwrap(client.GET('/portfolios/{address}/versions', { params: { ...params, query: page } }))
  )) {
    ledgers.push(version.ledger);
  }
  assert.deepEqual(ledgers, [7]);
});

test('paginate stops when the cursor is ignored', async () => {
  const pages = paginate(() => Promise.resolve({ items: [1], nextCursor: 'same' }));
  await pages.next();
  await pages.next();
  await assert.rejects(pages.next(), /same cursor twice/);
});

test('uploadFile sends multipart form data', async () => {
  const result = await uploadFile(client, new Blob(['hello'], { type: 'image/png' }), 'a.png');
  assert.deepEqual(result, { cid: 'bafy', size: 5 });
  assert.match(uploaded, /name="file"; filename="a.png"\r\nContent-Type: image\/png\r\n\r\nhello/);
});
