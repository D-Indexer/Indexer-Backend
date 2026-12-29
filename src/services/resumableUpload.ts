import { randomUUID } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError } from '../http/errors';
import { logger } from '../utils/logger';
import { MAX_UPLOAD_BYTES } from '../validation/schemas';
import {
  validateAndPin,
  type PinnedFile,
  type UploadLimits,
  type UploadPipelineDeps,
} from './uploadPipeline';

/**
 * Resumable upload service implementing a minimal tus 1.0-compatible protocol.
 *
 * Design notes:
 *  - Partial chunks are stored on disk (never buffered fully in memory).
 *  - Each upload has a metadata file (JSON) and a data file (binary chunks).
 *  - Uploads expire after `ttlMs`; a periodic sweep removes abandoned uploads.
 *  - On completion the assembled file goes through the same pipeline as
 *    single-request uploads (see uploadPipeline.ts) and is pinned.
 */

export interface UploadMetadata {
  id: string;
  /** Expected total size in bytes (from the tus Upload-Length header). */
  size: number;
  /** Original filename provided by the client. */
  filename: string;
  /** Declared content type provided by the client. */
  contentType: string;
  /** Bytes received so far. */
  offset: number;
  /** Creation timestamp (ms since epoch). */
  createdAt: number;
  /** Last update timestamp (ms since epoch). */
  updatedAt: number;
}

export interface CreateUploadInput {
  size: number;
  filename: string;
  contentType: string;
}

export type ResumableUploadResult = PinnedFile & Pick<UploadMetadata, 'size' | 'contentType' | 'filename'>;

export interface ResumableUploadsOptions extends UploadPipelineDeps {
  /** Directory for partial uploads; created on first use. */
  dir: string;
  /** Idle time after which an unfinished upload is removed. */
  ttlMs: number;
  limits: UploadLimits;
  maxBytes?: number;
}

export interface ResumableUploads {
  createUpload(input: CreateUploadInput): Promise<UploadMetadata>;
  getUpload(id: string): Promise<UploadMetadata>;
  appendChunk(id: string, offset: number, chunk: NodeJS.ReadableStream): Promise<UploadMetadata>;
  completeUpload(id: string): Promise<ResumableUploadResult>;
  removeUpload(id: string): Promise<void>;
  cleanupExpiredUploads(): Promise<number>;
  /** Sweep expired uploads periodically until `signal` aborts. */
  startCleanup(signal: AbortSignal, intervalMs?: number): void;
}

const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createResumableUploads(options: ResumableUploadsOptions): ResumableUploads {
  const { dir, ttlMs, limits, maxBytes = MAX_UPLOAD_BYTES } = options;

  function dataPath(id: string): string {
    return path.join(dir, `${id}.data`);
  }

  function metaPath(id: string): string {
    return path.join(dir, `${id}.json`);
  }

  function assertValidId(id: string): void {
    if (!UPLOAD_ID_PATTERN.test(id)) {
      throw new HttpError(400, 'Invalid upload id', true);
    }
  }

  async function ensureBaseDir(): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
  }

  async function writeMetadata(meta: UploadMetadata): Promise<void> {
    const tmp = `${metaPath(meta.id)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(meta), 'utf8');
    await fs.rename(tmp, metaPath(meta.id));
  }

  async function readMetadata(id: string): Promise<UploadMetadata> {
    assertValidId(id);
    let raw: string;
    try {
      raw = await fs.readFile(metaPath(id), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HttpError(404, 'Upload not found', true);
      }
      throw err;
    }
    const meta = JSON.parse(raw) as UploadMetadata;
    if (isExpired(meta)) {
      await removeUpload(id).catch(() => undefined);
      throw new HttpError(410, 'Upload expired', true);
    }
    return meta;
  }

  function isExpired(meta: UploadMetadata): boolean {
    return Date.now() - meta.updatedAt > ttlMs;
  }

  /**
   * Create a new resumable upload session.
   */
  async function createUpload(input: CreateUploadInput): Promise<UploadMetadata> {
    if (!Number.isFinite(input.size) || input.size <= 0) {
      throw new HttpError(400, 'Upload-Length must be a positive integer', true);
    }
    if (input.size > maxBytes) {
      throw new HttpError(413, `Upload exceeds maximum size of ${maxBytes} bytes`, true);
    }

    await ensureBaseDir();

    const id = randomUUID();
    const now = Date.now();
    const meta: UploadMetadata = {
      id,
      size: Math.floor(input.size),
      filename: input.filename,
      contentType: input.contentType,
      offset: 0,
      createdAt: now,
      updatedAt: now,
    };

    // Create an empty data file so subsequent appends have a target.
    await fs.writeFile(dataPath(id), Buffer.alloc(0));
    await writeMetadata(meta);

    return meta;
  }

  /**
   * Append a chunk to an existing upload.
   *
   * The chunk is streamed directly to disk; it is never fully buffered in
   * memory beyond the stream's internal high-water mark.
   *
   * @param id Upload id
   * @param offset Expected current offset (from Upload-Offset header)
   * @param chunk Readable stream of the incoming chunk
   * @returns Updated metadata
   */
  async function appendChunk(
    id: string,
    offset: number,
    chunk: NodeJS.ReadableStream
  ): Promise<UploadMetadata> {
    const meta = await readMetadata(id);

    if (offset !== meta.offset) {
      throw new HttpError(409, `Upload-Offset mismatch: expected ${meta.offset}, got ${offset}`, true);
    }

    if (meta.offset >= meta.size) {
      throw new HttpError(409, 'Upload already complete', true);
    }

    const remaining = meta.size - meta.offset;
    let written = 0;

    const target = createWriteStream(dataPath(id), { flags: 'a' });

    try {
      await pipeline(
        chunk,
        async function* enforceLimit(source: AsyncIterable<string | Buffer>) {
          for await (const part of source) {
            const buf = Buffer.from(part);
            if (written + buf.length > remaining) {
              throw new HttpError(413, 'Chunk exceeds declared Upload-Length', true);
            }
            written += buf.length;
            yield buf;
          }
        },
        target
      );
    } catch (err) {
      // Drop the partial chunk, so the stored bytes always match the recorded offset.
      target.destroy();
      await fs.truncate(dataPath(id), meta.offset);
      throw err;
    }

    meta.offset += written;
    meta.updatedAt = Date.now();
    await writeMetadata(meta);

    return meta;
  }

  /**
   * Remove an upload's data and metadata files.
   */
  async function removeUpload(id: string): Promise<void> {
    assertValidId(id);
    await Promise.allSettled([fs.unlink(dataPath(id)), fs.unlink(metaPath(id))]);
  }

  /**
   * Sweep expired uploads. Returns the number of uploads removed.
   */
  async function cleanupExpiredUploads(): Promise<number> {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return 0;
      }
      throw err;
    }

    const now = Date.now();
    let removed = 0;

    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const id = entry.slice(0, -'.json'.length);
      if (!UPLOAD_ID_PATTERN.test(id)) continue;

      try {
        const raw = await fs.readFile(path.join(dir, entry), 'utf8');
        const meta = JSON.parse(raw) as UploadMetadata;
        if (now - meta.updatedAt > ttlMs) {
          await removeUpload(id);
          removed += 1;
        }
      } catch {
        // Corrupt or missing metadata: remove orphaned files.
        await removeUpload(id).catch(() => undefined);
        removed += 1;
      }
    }

    return removed;
  }

  /**
   * Complete an upload: validate and pin the assembled file. The upload is kept
   * when pinning fails, so the client can retry, and removed when the content
   * is refused.
   */
  async function completeUpload(id: string): Promise<ResumableUploadResult> {
    const { offset, size, filename, contentType } = await readMetadata(id);
    if (offset !== size) {
      throw new HttpError(409, `Upload incomplete: received ${offset} of ${size} bytes`, true);
    }

    // At most maxBytes, the same amount a single-request upload buffers.
    const buffer = await fs.readFile(dataPath(id));
    if (buffer.byteLength !== size) {
      throw new HttpError(409, 'Stored file size does not match declared size', true);
    }

    let pinned: PinnedFile;
    try {
      pinned = await validateAndPin(
        { buffer, mimetype: contentType, originalname: filename, size },
        options,
        limits
      );
    } catch (err) {
      if (err instanceof HttpError && err.statusCode < 500) await removeUpload(id);
      throw err;
    }
    await removeUpload(id);
    return { ...pinned, size, contentType, filename };
  }

  function startCleanup(signal: AbortSignal, intervalMs = Math.max(60_000, Math.floor(ttlMs / 4))): void {
    if (signal.aborted) return;
    const timer = setInterval(() => {
      cleanupExpiredUploads().catch((err: unknown) => {
        logger.error('Resumable upload cleanup failed', { error: err instanceof Error ? err.message : err });
      });
    }, intervalMs);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  }

  return {
    createUpload,
    getUpload: readMetadata,
    appendChunk,
    completeUpload,
    removeUpload,
    cleanupExpiredUploads,
    startCleanup,
  };
}
