import { Router, Request, Response } from 'express';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { logger } from '../utils/logger';
import { isCidReferenced } from '../services/ipfs';

const router = Router();

const IPFS_GATEWAY = process.env.IPFS_GATEWAY || 'http://127.0.0.1:8080';
const IPFS_API = process.env.IPFS_API || 'http://127.0.0.1:5001';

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
  if (ext && CONTENT_TYPE_BY_EXT[ext]) {
    return CONTENT_TYPE_BY_EXT[ext];
  }
  if (upstreamType && upstreamType !== 'application/octet-stream') {
    return upstreamType;
  }
  return 'application/octet-stream';
}

function setSecurityHeaders(res: Response, cid: string, contentType?: string): void {
  res.setHeader('ETag', `"${cid}"`);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (contentType === 'image/svg+xml') {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
  } else {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    );
  }
}

function buildUpstreamUrl(
  cid: string,
  subPath: string,
  range?: { offset: number; length: number },
): string {
  const encodedPath = subPath
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  let base = `${IPFS_API}/api/v0/cat?arg=${encodeURIComponent(`/ipfs/${cid}`)}`;
  if (range) {
    base += `&offset=${range.offset}&length=${range.length}`;
  }
  return encodedPath ? `${base}/${encodedPath}` : base;
}

type ParsedRange =
  | { kind: 'none' }
  | { kind: 'ignore' }
  | { kind: 'range'; start: number; end: number };

/**
 * Parse a single `bytes=` range header. Multi-range requests are ignored
 * (served as 200) per the issue requirements. Returns `{ kind: 'range' }`
 * with an inclusive [start, end] pair when satisfiable against `total`.
 */
function parseSingleRange(
  header: string | undefined,
  total: number,
): ParsedRange {
  if (!header) return { kind: 'none' };
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return { kind: 'ignore' };
  const spec = trimmed.slice('bytes='.length).trim();
  if (!spec) return { kind: 'ignore' };
  // Multi-range (comma separated) -> ignore and serve 200.
  if (spec.includes(',')) return { kind: 'ignore' };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: 'ignore' };
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return { kind: 'ignore' };

  if (total <= 0) return { kind: 'ignore' };

  let start: number;
  let end: number;

  if (startStr === '') {
    // Suffix range: last N bytes.
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: 'ignore' };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(startStr);
    if (!Number.isFinite(start) || start < 0) return { kind: 'ignore' };
    if (endStr === '') {
      end = total - 1;
    } else {
      end = Number(endStr);
      if (!Number.isFinite(end) || end < start) return { kind: 'ignore' };
      end = Math.min(end, total - 1);
    }
  }

  if (start >= total || start > end) {
    return { kind: 'ignore' };
  }

  return { kind: 'range', start, end };
}

async function streamFromKubo(
  req: Request,
  res: Response,
  cid: string,
  subPath: string,
): Promise<void> {
  const rangeHeader = req.headers.range;

  // First, probe the total size via a HEAD-like cat request (offset=0, length=0)
  // so we can validate the requested range before streaming.
  let totalSize: number | null = null;
  if (rangeHeader) {
    const probeUrl = buildUpstreamUrl(cid, subPath, { offset: 0, length: 0 });
    try {
      const probe = await fetch(probeUrl, { method: 'POST' });
      if (probe.status === 404) {
        if (!res.headersSent) {
          res.status(404).json({ error: 'Content not found' });
        }
        return;
      }
      if (probe.ok || probe.status === 206) {
        const lenHeader = probe.headers.get('content-length');
        if (lenHeader && /^\d+$/.test(lenHeader)) {
          totalSize = Number(lenHeader);
        }
        // Drain the probe body to free the connection.
        try {
          await probe.body?.cancel();
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      logger.error({ err, cid }, 'Failed to contact Kubo for IPFS content');
      if (!res.headersSent) {
        res.status(502).json({ error: 'IPFS gateway unavailable' });
      }
      return;
    }
  }

  let parsed: ParsedRange = { kind: 'none' };
  if (rangeHeader && totalSize !== null) {
    parsed = parseSingleRange(rangeHeader, totalSize);
    if (parsed.kind === 'ignore') {
      // Unsatisfiable range -> 416 with Content-Range: bytes */<total>.
      // Note: multi-range requests are also ignored here; per the issue we
      // serve 200 for those. Distinguish by checking for a comma.
      const isMulti = rangeHeader.includes(',');
      if (!isMulti) {
        setSecurityHeaders(res, cid);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.status(416).end();
        return;
      }
      parsed = { kind: 'none' };
    }
  }

  const upstreamRange =
    parsed.kind === 'range'
      ? { offset: parsed.start, length: parsed.end - parsed.start + 1 }
      : undefined;

  const url = buildUpstreamUrl(cid, subPath, upstreamRange);

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(url, { method: 'POST' });
  } catch (err) {
    logger.error({ err, cid }, 'Failed to contact Kubo for IPFS content');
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
    logger.warn({ cid, status: upstream.status }, 'Kubo returned non-OK status');
    if (!res.headersSent) {
      res.status(502).json({ error: 'IPFS gateway error' });
    }
    return;
  }

  const contentType = sniffContentType(subPath, upstream.headers.get('content-type'));
  setSecurityHeaders(res, cid, contentType);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');

  if (parsed.kind === 'range' && totalSize !== null) {
    const length = parsed.end - parsed.start + 1;
    res.setHeader('Content-Range', `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
    res.setHeader('Content-Length', String(length));
    res.status(206);
  } else {
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }
    res.status(200);
  }

  if (!upstream.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(
    upstream.body as unknown as import('stream/web').ReadableStream<Uint8Array>,
  );

  try {
    await pipeline(nodeStream, res);
  } catch (err) {
    // Client disconnects / aborted streams are expected; log at debug level.
    logger.debug({ err, cid }, 'IPFS stream terminated');
    if (!res.writableEnded) {
      res.destroy();
    }
  }
}

router.get('/:cid/*', async (req: Request, res: Response) => {
  const rawCid = req.params.cid;
  const subPath = (req.params as Record<string, unknown>)[0] as string | undefined;

  if (!rawCid || !isValidCid(rawCid)) {
    res.status(400).json({ error: 'Invalid CID' });
    return;
  }

  const cid = rawCid;

  let referenced: boolean;
  try {
    referenced = await isCidReferenced(cid);
  } catch (err) {
    logger.error({ err, cid }, 'Failed to check IPFS allow-list');
    res.status(500).json({ error: 'Internal error' });
    return;
  }

  if (!referenced) {
    // Do not contact Kubo for unreferenced CIDs.
    res.status(404).json({ error: 'Not found' });
    return;
  }

  const safeSubPath = (subPath ?? '').replace(/^\/+/, '');
  if (safeSubPath.split('/').some((seg) => seg === '..' || seg === '.')) {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }

  await streamFromKubo(req, res, cid, safeSubPath);
});

// Also support the bare CID (no sub-path) case.
router.get('/:cid', async (req: Request, res: Response) => {
  const rawCid = req.params.cid;

  if (!rawCid || !isValidCid(rawCid)) {
    res.status(400).json({ error: 'Invalid CID' });
    return;
  }

  let referenced: boolean;
  try {
    referenced = await isCidReferenced(rawCid);
  } catch (err) {
    logger.error({ err, cid: rawCid }, 'Failed to check IPFS allow-list');
    res.status(500).json({ error: 'Internal error' });
    return;
  }

  if (!referenced) {
    res.status(404).json({ error: 'Not found' });
    return;
  }

  await streamFromKubo(req, res, rawCid, '');
});

export default router;