import { createHash } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Pool } from 'pg';

/**
 * Upload abuse controls: a content blocklist and per-client daily quotas.
 * Clients are identified by a salted hash of their IP; raw IPs are never stored.
 */

export interface UploadUsage {
  bytes: number;
  files: number;
}

export interface UploadReservation extends UploadUsage {
  clientHash: string;
  /** SHA-256 of the uploaded bytes (hex). */
  contentHash: string;
  /** UTC day the upload counts towards, `YYYY-MM-DD`. */
  day: string;
  maxBytes: number;
  maxFiles: number;
}

export type ReservationResult = 'reserved' | 'blocked' | 'quota_exceeded';

export interface QuotaStore {
  /** Check the blocklist and count the upload, in one step, if the quota allows it. */
  reserve(upload: UploadReservation): ReservationResult | Promise<ReservationResult>;
}

/** In-memory store for a single process and for tests. */
export class UploadQuotaStore implements QuotaStore {
  private readonly blocked = new Set<string>();
  private readonly usage = new Map<string, UploadUsage>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  blockContentHash(hash: string): void {
    this.blocked.add(hash);
  }

  getUsage(clientHash: string, at: Date = this.now()): UploadUsage {
    return this.usage.get(`${clientHash}:${utcDay(at)}`) ?? { bytes: 0, files: 0 };
  }

  listClientKeys(): string[] {
    return [...new Set([...this.usage.keys()].map((key) => key.split(':')[0] ?? key))];
  }

  reserve(upload: UploadReservation): ReservationResult {
    if (this.blocked.has(upload.contentHash)) return 'blocked';
    const key = `${upload.clientHash}:${upload.day}`;
    const used = this.usage.get(key) ?? { bytes: 0, files: 0 };
    const next = { bytes: used.bytes + upload.bytes, files: used.files + upload.files };
    if (next.bytes > upload.maxBytes || next.files > upload.maxFiles) return 'quota_exceeded';
    this.usage.set(key, next);
    return 'reserved';
  }
}

/** Store shared by every API replica (`upload_usage`, `content_blocklist`). */
export function createDbQuotaStore(db: Pick<Pool, 'query'>): QuotaStore {
  return {
    async reserve(upload) {
      const blocked = await db.query('SELECT 1 FROM content_blocklist WHERE content_hash = $1', [
        upload.contentHash,
      ]);
      if (blocked.rows.length > 0) return 'blocked';
      if (upload.bytes > upload.maxBytes || upload.files > upload.maxFiles) return 'quota_exceeded';

      // The WHERE clause makes check and increment atomic across replicas.
      const { rows } = await db.query(
        `INSERT INTO upload_usage AS u (client_hash, day, bytes_uploaded, file_count)
              VALUES ($1, $2, $3, $4)
         ON CONFLICT (client_hash, day) DO UPDATE
              SET bytes_uploaded = u.bytes_uploaded + EXCLUDED.bytes_uploaded,
                  file_count = u.file_count + EXCLUDED.file_count
            WHERE u.bytes_uploaded + EXCLUDED.bytes_uploaded <= $5
              AND u.file_count + EXCLUDED.file_count <= $6
         RETURNING u.client_hash`,
        [upload.clientHash, upload.day, upload.bytes, upload.files, upload.maxBytes, upload.maxFiles]
      );
      return rows.length > 0 ? 'reserved' : 'quota_exceeded';
    },
  };
}

export interface UploadQuotaOptions {
  store: QuotaStore;
  /** Salt used to hash client IPs. */
  salt: string;
  maxDailyBytes: number;
  maxDailyFiles: number;
  now?: () => Date;
}

/** Calendar day in UTC, `YYYY-MM-DD`. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Start of the next UTC day: when the quota resets. */
export function utcDayReset(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1));
}

/** Salted SHA-256 of a client IP. */
export function hashClientIp(ip: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex');
}

/** SHA-256 of an uploaded buffer, used for the content blocklist. */
export function hashContent(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** `req.ip` honours TRUST_PROXY; reading X-Forwarded-For here would let clients forge it. */
function clientIp(req: Request): string {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

/** Enforces the blocklist (403) and the daily quotas (429). Mount after multer, before pinning. */
export function createUploadQuotaMiddleware(options: UploadQuotaOptions): RequestHandler {
  const { store, salt, maxDailyBytes, maxDailyFiles } = options;
  const now = options.now ?? (() => new Date());

  return (req, res, next) => {
    const buffer = req.file?.buffer;
    if (!buffer) {
      next();
      return;
    }
    const at = now();

    const answer = (result: ReservationResult): void => {
      if (result === 'reserved') {
        next();
        return;
      }
      if (result === 'blocked') {
        res.status(403).json({ error: 'This content is not permitted on this node', requestId: req.id });
        return;
      }
      const resetAt = utcDayReset(at);
      res.setHeader('retry-after', String(Math.ceil((resetAt.getTime() - at.getTime()) / 1000)));
      res.status(429).json({
        error: 'Daily upload quota exceeded',
        resetAt: resetAt.toISOString(),
        quota: { bytes: maxDailyBytes, files: maxDailyFiles },
        requestId: req.id,
      });
    };

    const result = store.reserve({
      clientHash: hashClientIp(clientIp(req), salt),
      contentHash: hashContent(buffer),
      day: utcDay(at),
      bytes: buffer.length,
      files: 1,
      maxBytes: maxDailyBytes,
      maxFiles: maxDailyFiles,
    });
    if (typeof result === 'string') answer(result);
    else result.then(answer).catch(next);
  };
}
