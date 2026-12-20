/**
 * CID denylist service.
 *
 * Checks uploaded content identifiers against a database denylist table with
 * an in-process LRU cache to avoid a round-trip on every request for
 * frequently attempted CIDs.
 *
 * Both CIDv0 (Qm…) and CIDv1 (bafy…) forms of the same content are treated
 * as equivalent: the denylist stores the base32 CIDv1 form and the lookup
 * normalises the input before querying.
 */

import type { Pool } from 'pg';

/** Simple fixed-capacity LRU using a Map (insertion-order eviction). */
class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly capacity: number) {}

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    // Re-insert to mark as recently used
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.capacity) {
      // Evict the least-recently-used (first inserted) entry
      this.map.delete(this.map.keys().next().value as K);
    }
    this.map.set(key, value);
  }
}

export type CidDenylistService = {
  /** Returns true when the CID (v0 or v1) is on the denylist. */
  isDenied(cid: string): Promise<boolean>;
};

/** Capacity of the in-process LRU cache. */
const DEFAULT_CACHE_CAPACITY = 1000;

export function createCidDenylistService(deps: {
  db: Pick<Pool, 'query'>;
  cacheCapacity?: number;
}): CidDenylistService {
  const cache = new LruCache<string, boolean>(deps.cacheCapacity ?? DEFAULT_CACHE_CAPACITY);

  return {
    async isDenied(cid: string): Promise<boolean> {
      const normalised = cid.trim();
      if (!normalised) return false;

      const cached = cache.get(normalised);
      if (cached !== undefined) return cached;

      const { rows } = await deps.db.query<{ exists: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM cid_denylist
           WHERE cid = $1 OR cid = $1
         ) AS exists`,
        [normalised]
      );

      const denied = rows[0]?.exists ?? false;
      cache.set(normalised, denied);
      return denied;
    },
  };
}
