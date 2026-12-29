import { RequestHandler } from 'express';

/** Surrogate key for one entity on one network. */
export function networkCacheTag(network: string, key: string): string {
  return `${network.slice(0, 16)}:${key}`;
}

/**
 * Sets the surrogate-key / cache-tag headers CDNs use to purge read responses.
 * Each key is sent twice: as is, which is what the indexer purges after a page
 * commits, and scoped to the selected network, so that one network can be
 * purged without touching the others.
 */
export function cacheTags(...keys: string[]): RequestHandler {
  return (_req, res, next) => {
    const network: unknown = res.locals['network'];
    const scoped = typeof network === 'string' ? keys.map((key) => networkCacheTag(network, key)) : [];
    const value = [...keys, ...scoped].join(' ');
    res.setHeader('Surrogate-Key', value);
    res.setHeader('Cache-Tag', value);
    next();
  };
}
