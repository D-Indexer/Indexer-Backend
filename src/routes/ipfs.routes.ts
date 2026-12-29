import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { logger } from '../utils/logger';
import type { Dependencies } from './collections';

export interface IpfsRoutesDeps {
  db: Pick<Pool, 'query'>;
  /** Kubo RPC API base URL. */
  apiUrl: string;
}

// CIDv0: Qm... (base58btc, 46 chars)
// CIDv1: b... (base32) or other multibase prefixes; keep it permissive but safe.
const CID_V0_REGEX = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/;
const CID_V1_REGEX = /^[a-z2-7]{40,}$/i;

function isValidCid(cid: string): boolean {
  if (!cid || cid.length > 128) return false;
  if (CID_V0_REGEX.test(cid)) return true;
  // CIDv1 base32 (lowercase) typically starts with 'b'
  if (/^b[a-z2-7]{20,}$/.test(cid)) return true;
  // Be permissive for other multibase encodings but reject path traversal / control chars
  if (CID_V1_REGEX.test(cid) && !cid.includes('..') && !/[\s/\\]/.test(cid)) return true;
  return false;
}

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  wasm: 'application/wasm',
};

function sniffContentType(path: string, upstreamType?: string | null): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const known = CONTENT_TYPE_BY_EXT[ext];
  if (known) return known;
  if (upstreamType && upstreamType !== 'application/octet-stream') {
    return upstreamType;
  }
  return 'application/octet-stream';
}

/**
 * Strict CSP for user-uploaded content. `sandbox` (with no allow-* tokens)
 * forces a unique opaque origin, so active content (HTML, SVG, PDF) can never
 * run with the API origin's privileges (cookies, CORS trust, service workers).
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";

function setSecurityHeaders(res: Response, cid: string): void {
  res.setHeader('ETag', `"${cid}"`);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
}

function buildUpstreamUrl(apiUrl: string, cid: string, subPath: string): string {
  const encodedPath = subPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const base = `${apiUrl}/api/v0/cat?arg=${encodeURIComponent(`/ipfs/${cid}`)}`;
  return encodedPath ? `${base}/${encodedPath}` : base;
}

async function streamFromKubo(
  req: Request,
  res: Response,
  apiUrl: string,
  cid: string,
  subPath: string
): Promise<void> {
  const url = buildUpstreamUrl(apiUrl, cid, subPath);

  const headers: Record<string, string> = {};
  if (req.headers.range) {
    headers['Range'] = req.headers.range;
  }

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(url, { method: 'POST', headers });
  } catch (err) {
    logger.error('Failed to contact Kubo for IPFS content', {
      cid,
      error: err instanceof Error ? err.message : err,
    });
    if (!res.headersSent) {
      res.status(502).json({ error: 'IPFS gateway unavailable' });
    }
    return;
  }

  if (upstream.status === 404) {
    if (!res.headersSent) {
      res.status(404).json({ error: 'Content not found' });
    }
    return;
  }

  if (!upstream.ok && upstream.status !== 206) {
    logger.warn('Kubo returned non-OK status', { cid, status: upstream.status });
    if (!res.headersSent) {
      res.status(502).json({ error: 'IPFS gateway error' });
    }
    return;
  }

  const contentType = sniffContentType(subPath, upstream.headers.get('content-type'));
  setSecurityHeaders(res, cid);
  res.setHeader('Content-Type', contentType);

  const contentLength = upstream.headers.get('content-length');
  const contentRange = upstream.headers.get('content-range');
  const acceptRanges = upstream.headers.get('accept-ranges') ?? 'bytes';

  if (contentRange) {
    res.setHeader('Content-Range', contentRange);
  }
  if (contentLength) {
    res.setHeader('Content-Length', contentLength);
  }
  res.setHeader('Accept-Ranges', acceptRanges);

  res.status(upstream.status === 206 ? 206 : 200);

  if (!upstream.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(
    upstream.body as unknown as import('stream/web').ReadableStream<Uint8Array>
  );

  try {
    await pipeline(nodeStream, res);
  } catch (err) {
    // Client disconnects / aborted streams are expected; log at debug level.
    logger.debug('IPFS stream terminated', { cid, error: err instanceof Error ? err.message : err });
    if (!res.writableEnded) {
      res.destroy();
    }
  }
}

/**
 * Host-routing guard: content is only ever served from CONTENT_ORIGIN.
 * Requests arriving on any other host (e.g. the API host) are redirected to
 * the content origin, preserving the path and query string.
 */
export function contentOriginGuard(contentOrigin: string | undefined) {
  const target = contentOrigin ? new URL(contentOrigin) : null;
  return (req: Request, res: Response, next: () => void): void => {
    if (!target) {
      next();
      return;
    }
    const host = (req.headers.host ?? '').split(':')[0].toLowerCase();
    if (host === target.hostname.toLowerCase()) {
      next();
      return;
    }
    res.redirect(302, `${target.origin}${req.originalUrl}`);
  };
}

export function createIpfsRoutes({ db, apiUrl }: IpfsRoutesDeps): Router {
  const router = Router();

  const serve = async (req: Request, res: Response, cid: string, subPath: string): Promise<void> => {
    if (!isValidCid(cid)) {
      res.status(400).json({ error: 'Invalid CID' });
      return;
    }
    if (subPath.split('/').some((seg) => seg === '..' || seg === '.')) {
      res.status(400).json({ error: 'Invalid path' });
      return;
    }
    // Do not contact Kubo for unreferenced CIDs.
    if (!(await isCidReferenced(db, cid))) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await serveContent(req, res, apiUrl, cid, subPath);
  };

  router.get('/:cid', (req, res) => serve(req, res, req.params.cid, ''));
  // Express 5: a named wildcard is an array of path segments.
  router.get('/:cid/*splat', (req, res) => {
    const { cid, splat } = req.params as unknown as { cid: string; splat: string[] };
    return serve(req, res, cid, splat.join('/'));
  });

  return router;
}
import { once } from 'node:events';
import {
  isCidReferenced,
  fetchVerifiedFromGateway,
  IpfsNotFoundError,
  IpfsVerificationError,
  trustUpstreamFromEnv,
} from '../services/ipfs';
async function serveContent(req: Request, res: Response, apiUrl: string, cid: string, subPath: string): Promise<void> {
  // Local Kubo is trusted and uses its streaming `cat` endpoint directly.
  if (trustUpstreamFromEnv(process.env, apiUrl)) {
    await streamFromKubo(req, res, apiUrl, cid, subPath);
    return;
  }

  // Remote gateways must prove the bytes match the CID via a verified CAR.
  let chunks: AsyncGenerator<Uint8Array>;
  try {
    const response = await fetchVerifiedFromGateway({
      gateway: process.env.IPFS_GATEWAY || "http://127.0.0.1:8080",
      cid,
      subPath,
      ...(req.headers.range ? {} : {}),
    });
    chunks = response.chunks;
  } catch (err) {
    if (err instanceof IpfsNotFoundError) {
      if (!res.headersSent) res.status(404).json({ error: 'Content not found' });
      return;
    }
    logger.error({ err, cid }, 'Failed to fetch verified IPFS content');
    if (!res.headersSent) {
      res.status(502).json({ error: 'IPFS gateway unavailable' });
    }
    return;
  }

  // Pull the first verified chunk before sending headers so a tampered root
  // block is rejected with a clean error response.
  let first: IteratorResult<Uint8Array> | null = null;
  try {
    first = await chunks.next();
  } catch (err) {
    if (err instanceof IpfsNotFoundError) {
      if (!res.headersSent) res.status(404).json({ error: 'Content not found' });
      return;
    }
    logger.warn({ err, cid }, 'IPFS content failed verification before first byte');
    if (!res.headersSent) {
      res.status(502).json({
        error:
          err instanceof IpfsVerificationError ? 'IPFS content verification failed' : 'IPFS gateway error',
      });
    }
    return;
  }

  const contentType = sniffContentType(subPath, null);
  setSecurityHeaders(res, cid);
  res.setHeader('Content-Type', contentType);
  res.status(200);

  try {
    if (!first.done) {
      if (!res.write(first.value)) await once(res, 'drain');
      for await (const chunk of chunks) {
        if (!res.write(chunk)) await once(res, 'drain');
      }
    }
    res.end();
  } catch (err) {
    // Verification failed mid-stream (or the client disconnected). Abort the
    // transfer so the client never receives a complete tampered response.
    logger.warn({ err, cid }, 'IPFS verified stream aborted');
    if (!res.writableEnded) res.destroy();
  }
}
