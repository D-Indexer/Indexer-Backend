import { Pool } from 'pg';
import { LruCache } from '../cache';
import {
  createCacheInvalidationListener,
  publishCacheInvalidation,
  type CacheInvalidationListener,
} from '../db/client';
import { describeDb, waitFor } from './testUtils';

const connectionString = process.env['TEST_DATABASE_DIRECT_URL'] ?? process.env['TEST_DATABASE_URL'] ?? '';

// Applying the schema takes longer than Jest's default 5 s on a loaded machine.
jest.setTimeout(60_000);

describeDb('cache Postgres-backed invalidation', () => {
  let pool: Pool;
  let listener: CacheInvalidationListener;
  let cache: LruCache;

  beforeAll(() => {
    pool = new Pool({ connectionString });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    cache = new LruCache({ maxSize: 100, defaultTtlMs: 60_000 });
    listener = createCacheInvalidationListener({ connectionString, cache });
    listener.start();
    await waitFor(() => listener.isUp());
  });

  afterEach(async () => {
    await listener.stop();
  });

  it('invalidates tagged entries within one NOTIFY round trip', async () => {
    cache.set('indexer_state:1', { ledger: 100 }, { ttlMs: 60_000, tags: ['indexer_state'] });
    cache.set('template:list', [{ id: 'a' }], { ttlMs: 60_000, tags: ['template'] });
    cache.set('stats', { total: 5 }, { ttlMs: 60_000, tags: ['stats'] });

    expect(cache.get('indexer_state:1')).toEqual({ ledger: 100 });

    await publishCacheInvalidation(pool, ['indexer_state']);
    await waitFor(() => cache.get('indexer_state:1') === undefined);

    expect(cache.get('template:list')).toEqual([{ id: 'a' }]);
    expect(cache.get('stats')).toEqual({ total: 5 });
  });

  it('invalidates multiple tags across separate NOTIFY messages', async () => {
    cache.set('template:list', [{ id: 'a' }], { ttlMs: 60_000, tags: ['template'] });
    cache.set('template:detail:a', { id: 'a' }, { ttlMs: 60_000, tags: ['template'] });
    cache.set('stats', { total: 5 }, { ttlMs: 60_000, tags: ['stats'] });

    await publishCacheInvalidation(pool, ['template']);
    await waitFor(() => cache.get('template:list') === undefined);

    expect(cache.get('template:detail:a')).toBeUndefined();
    expect(cache.get('stats')).toEqual({ total: 5 });

    await publishCacheInvalidation(pool, ['stats']);
    await waitFor(() => cache.get('stats') === undefined);
  });

  it('serves stale data while LISTEN is down, then flushes on reconnect', async () => {
    cache.set('indexer_state:1', { ledger: 100 }, { ttlMs: 60_000, tags: ['indexer_state'] });
    await listener.stop();
    expect(listener.isUp()).toBe(false);

    // The notification is lost: nobody listens.
    await publishCacheInvalidation(pool, ['indexer_state']);
    expect(cache.get('indexer_state:1')).toEqual({ ledger: 100 });

    listener.start();
    await waitFor(() => cache.get('indexer_state:1') === undefined);
  });

  it('reconnects by itself and flushes when the backend is terminated', async () => {
    cache.set('stats', { total: 5 }, { ttlMs: 60_000, tags: ['stats'] });

    await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND query = 'LISTEN cache_invalidate'`
    );

    await waitFor(() => cache.get('stats') === undefined);
    await waitFor(() => listener.isUp());
  });

  it('bounds staleness by TTL when LISTEN is down', async () => {
    cache.set('indexer_state:1', { ledger: 100 }, { ttlMs: 100, tags: ['indexer_state'] });
    await listener.stop();

    expect(cache.get('indexer_state:1')).toEqual({ ledger: 100 });
    await waitFor(() => cache.get('indexer_state:1') === undefined, { timeoutMs: 1_000 });
  });
});
