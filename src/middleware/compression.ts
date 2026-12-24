import zlib from 'node:zlib';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Minimum response body size in bytes before compression is applied (1 KB). */
export const DEFAULT_COMPRESSION_THRESHOLD = 1024;

/** Default Brotli compression quality (balanced speed/ratio for dynamic API JSON). */
export const DEFAULT_BROTLI_QUALITY = 4;

export interface CompressionOptions {
  /** Enable or disable response compression (defaults to `true`). */
  enabled?: boolean;
  /** Minimum payload size in bytes before compressing (defaults to `1024`). */
  threshold?: number;
  /** Brotli quality level 0–11 (defaults to `4`). */
  brotliQuality?: number;
}

type SupportedEncoding = 'br' | 'gzip';

const INCOMPRESSIBLE_EXACT_TYPES = new Set([
  'text/event-stream',
  'application/gzip',
  'application/x-gzip',
  'application/zip',
  'application/zstd',
  'application/br',
  'application/x-bzip2',
  'application/x-xz',
  'application/pdf',
  'application/wasm',
  'font/woff',
  'font/woff2',
]);

const INCOMPRESSIBLE_PREFIXES = ['image/', 'video/', 'audio/'];

/**
 * Returns `true` when the given `Content-Type` header should never be compressed
 * (e.g. SSE streams and already-compressed binary media).
 */
export function isIncompressibleContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime) return false;
  if (INCOMPRESSIBLE_EXACT_TYPES.has(mime)) return true;
  return INCOMPRESSIBLE_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

/**
 * Select the best supported encoding (`br` or `gzip`) from an `Accept-Encoding`
 * header, honouring q-values and preferring Brotli on ties.
 */
export function negotiateEncoding(acceptEncoding: string | undefined): SupportedEncoding | null {
  if (!acceptEncoding) return null;

  let brQ = -1;
  let gzipQ = -1;
  let wildcardQ = -1;

  for (const part of acceptEncoding.split(',')) {
    const tokens = part.trim().toLowerCase().split(';');
    const coding = tokens[0]?.trim();
    if (!coding) continue;

    let q = 1;
    for (let i = 1; i < tokens.length; i += 1) {
      const param = tokens[i]?.trim();
      if (param?.startsWith('q=')) {
        const parsed = Number.parseFloat(param.slice(2));
        if (!Number.isNaN(parsed)) q = parsed;
      }
    }

    if (coding === 'br') brQ = q;
    else if (coding === 'gzip' || coding === 'x-gzip') gzipQ = Math.max(gzipQ, q);
    else if (coding === '*') wildcardQ = q;
  }

  const effectiveBr = brQ >= 0 ? brQ : wildcardQ > 0 ? wildcardQ : 0;
  const effectiveGzip = gzipQ >= 0 ? gzipQ : wildcardQ > 0 ? wildcardQ : 0;

  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  if (effectiveBr >= effectiveGzip) return 'br';
  return 'gzip';
}

function appendVaryHeader(res: Response, field: string): void {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', field);
    return;
  }
  const values = (Array.isArray(existing) ? existing.join(',') : String(existing))
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (values.some((v) => v.toLowerCase() === field.toLowerCase() || v === '*')) {
    return;
  }
  res.setHeader('Vary', [...values, field].join(', '));
}

function weakenEtag(res: Response): void {
  const etag = res.getHeader('ETag');
  if (typeof etag !== 'string') return;
  const trimmed = etag.trim();
  if (trimmed.length === 0 || trimmed.startsWith('W/')) return;
  res.setHeader('ETag', `W/${trimmed}`);
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, encoding ?? 'utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk));
}

function shouldSkipResponse(res: Response): boolean {
  const status = res.statusCode;
  if (status < 200 || status === 204 || status === 304) return true;

  const contentEncoding = res.getHeader('Content-Encoding');
  if (contentEncoding && String(contentEncoding).toLowerCase() !== 'identity') {
    return true;
  }

  const cacheControl = res.getHeader('Cache-Control');
  if (cacheControl && /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(String(cacheControl))) {
    return true;
  }

  const contentType = res.getHeader('Content-Type');
  if (isIncompressibleContentType(contentType ? String(contentType) : undefined)) {
    return true;
  }

  return false;
}

/**
 * Response compression middleware using Node's built-in `zlib` (Brotli quality 4
 * with gzip fallback), a configurable byte threshold (default 1 KB), SSE and
 * media passthrough, `Vary: Accept-Encoding`, and weak ETags for compressed
 * representations.
 */
export function compressionMiddleware(options: CompressionOptions = {}): RequestHandler {
  const enabled = options.enabled ?? true;
  const threshold = options.threshold ?? DEFAULT_COMPRESSION_THRESHOLD;
  const brotliQuality = options.brotliQuality ?? DEFAULT_BROTLI_QUALITY;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled || req.method === 'HEAD') {
      next();
      return;
    }

    const encoding = negotiateEncoding(req.header('accept-encoding'));
    if (!encoding) {
      next();
      return;
    }

    const originalWrite = res.write.bind(res);
    const originalEnd = res.end.bind(res);

    let decided = false;
    let compressing = false;
    let buffered: Buffer[] = [];
    let bufferedBytes = 0;
    let compressor: zlib.BrotliCompress | zlib.Gzip | null = null;

    const flushUncompressed = (): void => {
      decided = true;
      compressing = false;
      for (const buf of buffered) {
        originalWrite(buf);
      }
      buffered = [];
      bufferedBytes = 0;
    };

    const startCompression = (): void => {
      decided = true;
      compressing = true;

      appendVaryHeader(res, 'Accept-Encoding');
      res.removeHeader('Content-Length');
      res.setHeader('Content-Encoding', encoding);
      weakenEtag(res);

      compressor =
        encoding === 'br'
          ? zlib.createBrotliCompress({
              params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: brotliQuality,
              },
            })
          : zlib.createGzip();

      compressor.on('data', (chunk: Buffer) => {
        originalWrite(chunk);
      });

      compressor.on('end', () => {
        originalEnd();
      });

      compressor.on('error', () => {
        res.destroy();
      });

      for (const buf of buffered) {
        compressor.write(buf);
      }
      buffered = [];
      bufferedBytes = 0;
    };

    res.write = ((
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void,
    ): boolean => {
      const chunkEncoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;

      if (!decided && shouldSkipResponse(res)) {
        flushUncompressed();
      }

      if (decided) {
        if (compressing && compressor) {
          return compressor.write(toBuffer(chunk, chunkEncoding), callback);
        }
        return originalWrite(chunk as Uint8Array, encodingOrCb as BufferEncoding, cb);
      }

      const buf = toBuffer(chunk, chunkEncoding);
      buffered.push(buf);
      bufferedBytes += buf.length;

      if (bufferedBytes >= threshold) {
        startCompression();
      }

      if (callback) callback(null);
      return true;
    }) as Response['write'];

    res.end = ((
      chunk?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ): Response => {
      const hasChunk = chunk !== undefined && typeof chunk !== 'function';
      const chunkEncoding = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback =
        typeof chunk === 'function'
          ? (chunk as () => void)
          : typeof encodingOrCb === 'function'
            ? encodingOrCb
            : cb;

      if (hasChunk) {
        const buf = toBuffer(chunk, chunkEncoding);
        if (decided) {
          if (compressing && compressor) {
            compressor.end(buf, callback);
            return res;
          }
          return originalEnd(buf, callback);
        }
        buffered.push(buf);
        bufferedBytes += buf.length;
      }

      if (!decided) {
        if (!shouldSkipResponse(res) && bufferedBytes >= threshold) {
          startCompression();
          if (compressor) {
            compressor.end(callback);
            return res;
          }
        } else {
          if (!shouldSkipResponse(res)) {
            appendVaryHeader(res, 'Accept-Encoding');
          }
          flushUncompressed();
          return originalEnd(callback);
        }
      }

      if (compressing && compressor) {
        compressor.end(callback);
        return res;
      }

      return originalEnd(callback);
    }) as Response['end'];

    next();
  };
}
