import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { cacheTags } from '../middleware/cacheTags';
import { conditionalGet, resourceEtag } from '../middleware/conditionalGet';
import { networkId, networkMiddleware } from '../middleware/network';

jest.mock('../config/env', () => ({
  getEnv: () => ({ API_CACHE_MAX_AGE_S: 60, API_CACHE_SWR_S: 30 }),
}));

// supertest ships no type declarations.
const request = jest.requireActual('supertest');

const MAINNET = 'Public Global Stellar Network ; September 2015';
const TESTNET = 'Test SDF Network ; September 2015';
const NAMES: Record<string, string> = { [networkId(MAINNET)]: 'mainnet', [networkId(TESTNET)]: 'testnet' };
/** Same change marker on both networks: the case where unscoped ETags collide. */
const updatedAt = new Date('2026-11-09T22:17:47Z');

type Headers = Record<string, string>;
type Reply = { status: number; headers: Headers; body: { network?: string } };
type Variant = { vary: string[]; requestHeaders: Headers; reply: Reply };

/**
 * A small shared cache: LRU by URL, one stored variant per combination of the
 * request headers named in `Vary` (RFC 9111). When `stale`, it revalidates with
 * the ETags of all variants of the URL, as RFC 9111 section 4.3.1 allows.
 */
class CachingProxy {
  private readonly entries = new Map<string, Variant[]>();
  hits = 0;
  revalidated = 0;
  stale = false;

  constructor(
    private readonly origin: string,
    private readonly maxUrls = 10
  ) {}

  async get(url: string, headers: Headers = {}): Promise<Reply> {
    const key = `${headers['host'] ?? ''}${url}`;
    const variants = this.entries.get(key) ?? [];
    const match = variants.find((variant) =>
      variant.vary.every((name) => variant.requestHeaders[name] === headers[name])
    );
    if (match && !this.stale) {
      this.hits += 1;
      return match.reply;
    }

    const etags = variants.map((variant) => variant.reply.headers['etag']).join(', ');
    const reply: Reply = await request(this.origin)
      .get(url)
      .set({ ...headers, ...(etags ? { 'if-none-match': etags } : {}) });
    if (reply.status === 304) {
      this.revalidated += 1;
      const selected = variants.find((variant) => variant.reply.headers['etag'] === reply.headers['etag']);
      if (!selected) throw new Error('304 for an ETag the proxy does not hold');
      return selected.reply;
    }

    const vary = (reply.headers['vary'] ?? '').split(',').map((name) => name.trim().toLowerCase());
    this.entries.delete(key);
    this.entries.set(key, [
      ...variants.filter((variant) => variant !== match),
      { vary: vary.filter(Boolean), requestHeaders: headers, reply },
    ]);
    if (this.entries.size > this.maxUrls) this.entries.delete([...this.entries.keys()][0] ?? '');
    return reply;
  }
}

describe('network-scoped responses behind a shared cache', () => {
  let server: Server;
  let origin: string;
  let proxy: CachingProxy;

  beforeAll((done) => {
    const app = express();
    app.set('trust proxy', true);
    app.use(networkMiddleware(MAINNET));
    app.get('/folders/:address', cacheTags('folder:GABC'), (req, res) => {
      conditionalGet(resourceEtag(updatedAt), updatedAt, req, res);
      res.json({ network: NAMES[res.locals['network']] ?? 'unknown' });
    });
    server = app.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  beforeEach(() => {
    proxy = new CachingProxy(origin);
  });

  const networkOf = async (url: string, headers?: Headers) => (await proxy.get(url, headers)).body.network;

  it.each<[string, string, Headers]>([
    ['X-Stellar-Network name', '/folders/GABC', { 'x-stellar-network': 'testnet' }],
    ['X-Stellar-Network passphrase', '/folders/GABC', { 'x-stellar-network': TESTNET }],
    ['X-Stellar-Network id', '/folders/GABC', { 'x-stellar-network': networkId(TESTNET) }],
    ['X-Forwarded-Host', '/folders/GABC', { 'x-forwarded-host': 'testnet.example.com' }],
    ['Host', '/folders/GABC', { host: 'testnet.example.com' }],
    ['?network=', '/folders/GABC?network=testnet', {}],
  ])('keeps networks apart when testnet is selected by %s', async (_name, url, headers) => {
    for (let round = 0; round < 3; round++) {
      expect(await networkOf('/folders/GABC')).toBe('mainnet');
      expect(await networkOf(url, headers)).toBe('testnet');
    }
    // The cache really was used: only the first request per network was a miss.
    expect(proxy.hits).toBe(4);
  });

  it('is safe when the header-selected response is cached first', async () => {
    expect(await networkOf('/folders/GABC', { 'x-stellar-network': 'testnet' })).toBe('testnet');
    expect(await networkOf('/folders/GABC')).toBe('mainnet');
  });

  it('never revalidates one network with the ETag of another', async () => {
    proxy.stale = true;
    expect(await networkOf('/folders/GABC')).toBe('mainnet');
    expect(await networkOf('/folders/GABC', { 'x-stellar-network': 'testnet' })).toBe('testnet');
    expect(proxy.revalidated).toBe(0);

    expect(await networkOf('/folders/GABC')).toBe('mainnet');
    expect(await networkOf('/folders/GABC', { 'x-stellar-network': 'testnet' })).toBe('testnet');
    expect(proxy.revalidated).toBe(2);
  });

  it('sends the same Vary on 200 and 304, and no body on 304', async () => {
    const ok = await request(origin).get('/folders/GABC').expect(200);
    const notModified = await request(origin)
      .get('/folders/GABC')
      .set('if-none-match', ok.headers.etag)
      .expect(304);

    expect(ok.headers.vary).toBe('X-Stellar-Network, X-Forwarded-Host, Origin');
    expect(notModified.headers.vary).toBe(ok.headers.vary);
    expect(notModified.headers.etag).toBe(ok.headers.etag);
    expect(notModified.text).toBe('');
  });

  it('prefers ?network= over the header', async () => {
    const headers = { 'x-stellar-network': 'testnet' };
    expect(await networkOf('/folders/GABC?network=mainnet', headers)).toBe('mainnet');
  });

  it('scopes surrogate keys to the network and keeps the key the indexer purges', async () => {
    const mainnet = await request(origin).get('/folders/GABC');
    const testnet = await request(origin).get('/folders/GABC?network=testnet');

    const scoped = (id: string) => `folder:GABC ${networkId(id).slice(0, 16)}:folder:GABC`;
    expect(mainnet.headers['surrogate-key']).toBe(scoped(MAINNET));
    expect(testnet.headers['surrogate-key']).toBe(scoped(TESTNET));
    expect(testnet.headers['cache-tag']).toBe(testnet.headers['surrogate-key']);
  });
});
