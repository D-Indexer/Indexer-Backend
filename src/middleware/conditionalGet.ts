import { createHash } from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import type { AppEnv } from '../config/env';

export type CachePolicy = Pick<AppEnv, 'API_CACHE_MAX_AGE_S' | 'API_CACHE_SWR_S'>;

/** Default policy: responses are revalidated every time. */
export const NO_CACHE: CachePolicy = { API_CACHE_MAX_AGE_S: 0, API_CACHE_SWR_S: 0 };

/** Bump when a response body shape changes so cached copies are invalidated. */
export const RESPONSE_SHAPE_VERSION = 'v1';

/**
 * Strong ETag for one resource: shape version + its last change marker +
 * optional representation variant (e.g. effective `fields` and `include`).
 */
export function resourceEtag(marker: string | Date | null | undefined, variant?: string): string {
  const value = marker instanceof Date ? marker.toISOString() : (marker ?? 'none');
  const key = variant ? `${RESPONSE_SHAPE_VERSION}:${value}:${variant}` : `${RESPONSE_SHAPE_VERSION}:${value}`;
  const hash = createHash('sha256').update(key).digest('base64url');
  return `"${hash.slice(0, 27)}"`;
}

/**
 * Strong ETag for a collection: shape version + count + newest change marker +
 * optional representation variant (e.g. effective `fields` and `include`).
 */
export function collectionEtag(
  items: Array<{ marker: string | Date | null | undefined }>,
  variant?: string,
): string {
  let newest: string | null = null;
  for (const item of items) {
    const value = item.marker instanceof Date ? item.marker.toISOString() : (item.marker ?? null);
    if (value !== null && (newest === null || value > newest)) newest = value;
  }
  return resourceEtag(`count=${items.length};newest=${newest ?? 'none'}`, variant);
}

/**
 * Tie an ETag to the selected network. The same entity can have the same change
 * marker on two networks, and a cache revalidating with the wrong network's ETag
 * must not get a 304.
 */
function networkEtag(etag: string, res: Response): string {
  const network: unknown = res.locals['network'];
  return typeof network === 'string' ? etag.replace(/"$/, `-${network.slice(0, 16)}"`) : etag;
}

function etagMatches(header: string, etag: string): boolean {
  if (header.trim() === '*') return true;
  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === etag);
}

function notModifiedSince(header: string, lastModified: Date): boolean {
  const since = Date.parse(header);
  if (Number.isNaN(since)) return false;
  // HTTP dates have second precision.
  return Math.floor(lastModified.getTime() / 1000) * 1000 <= since;
}

/**
 * Conditional GET for read endpoints: sets `Cache-Control`, `ETag` and
 * `Last-Modified`, and answers `304 Not Modified` (no body) when the client's
 * `If-None-Match` / `If-Modified-Since` still matches. Returns true when it
 * answered, in which case the caller must not send a body.
 */
export function conditionalGet(
  entityEtag: string,
  lastModified: Date | null,
  req: Request,
  res: Response
): boolean {
  const env = getEnv();
  const etag = networkEtag(entityEtag, res);
  // Append: the network middleware and CORS have already added their own fields.
  res.vary('Origin');
  res.setHeader(
    'Cache-Control',
    env.API_CACHE_MAX_AGE_S > 0
      ? `public, max-age=${env.API_CACHE_MAX_AGE_S}, stale-while-revalidate=${env.API_CACHE_SWR_S}`
      : 'no-store'
  );
  res.setHeader('ETag', etag);
  if (lastModified) res.setHeader('Last-Modified', lastModified.toUTCString());
  res.setHeader('Vary', 'Origin');

  const ifNoneMatch = req.header('if-none-match');
  const ifModifiedSince = req.header('if-modified-since');

  const fresh = ifNoneMatch
    ? etagMatches(ifNoneMatch, etag)
    : ifModifiedSince && lastModified
      ? notModifiedSince(ifModifiedSince, lastModified)
      : false;

  if (fresh) {
    res.status(304).end();
    return true;
  }
  return false;
}

/** `Cache-Control: no-store` for endpoints whose responses must never be cached. */
export function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}
