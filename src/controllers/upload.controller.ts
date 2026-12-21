import { Request, Response } from 'express';
import { pinFile } from '../services/ipfs';
import { uploadFileSchema } from '../validation/schemas';
import { sniffContentType } from '../validation/fileType';
import { validateImageDimensions } from '../validation/imageDimensions';
import { validatePdf } from '../validation/pdf';
import { badRequest } from '../http/errors';
import { createHash } from 'crypto';
import pool from '../db/client';
import { sanitizeImage, sanitizeSvg } from '../services/imageSanitize';
import sharp from 'sharp';

const RENDITION_WIDTHS = [256, 768, 1536] as const;
const RENDITION_FORMATS = ['webp', 'avif'] as const;
type RenditionFormat = (typeof RENDITION_FORMATS)[number];

interface Rendition {
  width: number;
  format: RenditionFormat;
  cid: string;
}

// Bounded concurrency queue for CPU-heavy rendition generation.
class BoundedQueue {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = maxConcurrent;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiting.shift();
      if (next) next();
    }
  }
}

const renditionQueue = new BoundedQueue(2);

const isSvg = (mimetype: string, buffer: Buffer): boolean => {
  if (mimetype === 'image/svg+xml') return true;
  const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return head.startsWith('<svg') || head.startsWith('<?xml');
};

const isImage = (mimetype: string): boolean => mimetype.startsWith('image/');

const renditionCacheKey = (sourceCid: string, width: number, format: RenditionFormat): string =>
  `${sourceCid}:${width}:${format}`;

const getCachedRenditions = async (sourceCid: string): Promise<Rendition[] | null> => {
  const result = await pool.query(
    `SELECT width, format, cid FROM image_renditions WHERE source_cid = $1 ORDER BY width ASC, format ASC`,
    [sourceCid],
  );
  if (result.rows.length === 0) return null;
  return result.rows.map((row) => ({
    width: Number(row.width),
    format: row.format as RenditionFormat,
    cid: row.cid as string,
  }));
};

const storeRendition = async (
  sourceCid: string,
  width: number,
  format: RenditionFormat,
  cid: string,
): Promise<void> => {
  await pool.query(
    `INSERT INTO image_renditions (source_cid, width, format, cid)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (source_cid, width, format) DO NOTHING`,
    [sourceCid, width, format, cid],
  );
};

const generateRenditions = async (buffer: Buffer, sourceCid: string): Promise<Rendition[]> => {
  const cached = await getCachedRenditions(sourceCid);
  if (cached) return cached;

  const metadata = await sharp(buffer).metadata();
  const sourceWidth = metadata.width ?? 0;

  const renditions: Rendition[] = [];

  for (const width of RENDITION_WIDTHS) {
    if (sourceWidth > 0 && width > sourceWidth) continue;

    for (const format of RENDITION_FORMATS) {
      const renditionCid = await renditionQueue.run(async () => {
        const key = renditionCacheKey(sourceCid, width, format);
        const existing = await pool.query(
          `SELECT cid FROM image_renditions WHERE source_cid = $1 AND width = $2 AND format = $3`,
          [sourceCid, width, format],
        );
        if (existing.rows.length > 0) {
          return existing.rows[0].cid as string;
        }

        const pipeline = sharp(buffer).resize({ width, withoutEnlargement: true });
        const output =
          format === 'webp'
            ? await pipeline.webp({ quality: 80 }).toBuffer()
            : await pipeline.avif({ quality: 50 }).toBuffer();

        const filename = `${key}.${format}`;
        const cid = await pinFile(output, filename);
        await storeRendition(sourceCid, width, format, cid);
        return cid;
      });

      renditions.push({ width, format, cid: renditionCid });
    }
  }

  return renditions;
};

const validateFileContent = async (
  buffer: Buffer,
  mimetype: string,
  originalname: string,
): Promise<void> => {
  const sniffed = sniffContentType(buffer);
  if (sniffed && sniffed !== mimetype) {
    throw badRequest(`File content does not match declared type ${mimetype}`);
  }

  if (mimetype === 'application/pdf') {
    await validatePdf(buffer);
  } else if (isImage(mimetype) && !isSvg(mimetype, buffer)) {
    await validateImageDimensions(buffer);
  }
};

export const upload = async (req: Request, res: Response): Promise<void> => {
  const file = req.file;
  if (!file) throw badRequest('No file provided');

  const result = uploadFileSchema.safeParse({ mimetype: file.mimetype, size: file.size });
  if (!result.success) {
    const firstError = result.error.errors[0];
    throw badRequest(firstError ? firstError.message : 'Invalid file');
  }

  await validateFileContent(file.buffer, file.mimetype, file.originalname);

  let buffer = file.buffer;
  let mimetype = file.mimetype;

  if (isSvg(file.mimetype, file.buffer)) {
    buffer = await sanitizeSvg(file.buffer);
    mimetype = 'image/svg+xml';
  } else if (isImage(file.mimetype)) {
    buffer = await sanitizeImage(file.buffer);
  }

  const originalCid = await pinFile(buffer, file.originalname);

  let renditions: Rendition[] = [];
  if (isImage(mimetype) && !isSvg(mimetype, buffer)) {
    renditions = await generateRenditions(buffer, originalCid);
  }

  res.json({ original: originalCid, renditions });
};