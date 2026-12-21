import { LruCache, readKey } from '../cache';

/** A load the test settles by hand, like a query that is still running. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('LruCache request coalescing', () => {
  it('runs one load for 1,000 concurrent misses and counts the rest as coalesced', async () => {
    const cache = new LruCache();
    const query = deferred<string>();
    const load = jest.fn(() => query.promise);

    const reads = Array.from({ length: 1000 }, () => cache.getOrSet('k', load));
    query.resolve('value');

    expect(new Set(await Promise.all(reads))).toEqual(new Set(['value']));
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ misses: 1000, coalesced: 999, sets: 1 });
  });

  it('keeps TTL semantics: hits skip the load, expiry loads again', async () => {
    let now = 0;
    const cache = new LruCache({ defaultTtlMs: 100, now: () => now });
    const load = jest.fn(async () => 'value');

    await cache.getOrSet('k', load);
    await cache.getOrSet('k', load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toMatchObject({ hits: 1, coalesced: 0 });

    now = 100;
    await cache.getOrSet('k', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('coalesce() shares the running load but stores nothing', async () => {
    const cache = new LruCache();
    const load = jest.fn(async () => null);

    await Promise.all([cache.coalesce('k', load), cache.coalesce('k', load)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);

    await cache.coalesce('k', load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not share loads between different keys', async () => {
    const cache = new LruCache();
    const load = jest.fn(async () => 'value');

    await Promise.all([cache.coalesce('a', load), cache.coalesce('b', load)]);

    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.stats().coalesced).toBe(0);
  });

  it('gives a failure to every waiting caller, then loads again', async () => {
    const cache = new LruCache();
    const query = deferred<string>();
    const reads = [cache.getOrSet('k', () => query.promise), cache.getOrSet('k', () => query.promise)];
    query.reject(new Error('db down'));

    const results = await Promise.allSettled(reads);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    await expect(cache.getOrSet('k', async () => 'ok')).resolves.toBe('ok');
  });

  it('turns a synchronous throw into a rejection and does not get stuck', async () => {
    const cache = new LruCache();
    const boom = () => {
      throw new Error('boom');
    };

    await expect(cache.coalesce('k', boom)).rejects.toThrow('boom');
    await expect(cache.coalesce('k', () => 'ok')).resolves.toBe('ok');
  });

  it.each([
    ['tag invalidation', (cache: LruCache) => cache.invalidateTag('t')],
    ['flush', (cache: LruCache) => cache.flush()],
    ['delete', (cache: LruCache) => cache.delete('k')],
  ])('never stores or shares a load that was overtaken by a %s', async (_name, invalidate) => {
    const cache = new LruCache();
    const stale = deferred<string>();
    const fresh = deferred<string>();

    const before = cache.getOrSet('k', () => stale.promise, { tags: ['t'] });
    invalidate(cache);
    const after = cache.getOrSet('k', () => fresh.promise, { tags: ['t'] });

    fresh.resolve('fresh');
    await expect(after).resolves.toBe('fresh');
    stale.resolve('stale');
    await expect(before).resolves.toBe('stale');
    expect(cache.get('k')).toBe('fresh');
  });

  it('does not overwrite an explicit set() with an older load', async () => {
    const cache = new LruCache();
    const query = deferred<string>();
    const read = cache.getOrSet('k', () => query.promise);
    cache.set('k', 'newer');
    query.resolve('older');

    await read;
    expect(cache.get('k')).toBe('newer');
  });
});

describe('readKey', () => {
  it('separates networks, routes and parameters', () => {
    const keys = [
      readKey('folders/name', 'testnet', 'a'),
      readKey('folders/name', 'mainnet', 'a'),
      readKey('folders/name', undefined, 'a'),
      readKey('folders/address', 'testnet', 'a'),
      readKey('folders/name', 'testnet', 'a', 5),
      readKey('folders/name', 'testnet', 'a","5'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
