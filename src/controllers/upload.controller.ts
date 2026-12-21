import { Request, Response } from 'express';
import { createReadStream } from 'fs';
import { unlink } from 'fs/promises';
import { pinFile, pinFileStream, unpinFile } from '../services/ipfs';
import { uploadFileSchema } from '../validation/schemas';
import { sniffContentType } from '../validation/fileType';
import { validateImageDimensions } from '../validation/imageDimensions';
import { validatePdf } from '../validation/pdf';
import { badRequest } from '../http/errors';
import { createHash } from 'crypto';
import pool from '../db/client';
import { sanitizeImage, computePerceptualHash } from '../services/imageSanitize';
import { checkPerceptualDenylist, recordPerceptualAudit } from '../services/perceptualDenylist';

/**
 * A file handed to the controller by the streaming upload middleware.
 *
 * - `stream`: a readable stream of the file content (used for non-image/non-PDF
 *   files, which are forwarded directly to Kubo without buffering).
 * - `tempPath`: path to a bounded temp-file spool (used for images and PDFs,
 *   which need the full file for sanitisation/validation).
 * - `size`: number of bytes counted on the fly by the middleware.
 * - `mimetype`: sniffed content type from the first chunk.
 */
export interface UploadedFileRef {
  stream?: NodeJS.ReadableStream;
  tempPath?: string;
  size: number;
  mimetype: string;
  originalname: string;
}

const PERCEPTUAL_HAMMING_THRESHOLD = Number(
  process.env.PERCEPTUAL_HAMMING_THRESHOLD ?? 6,
);

const getUploadedFile = (req: Request): UploadedFileRef | undefined => {
  const fromMiddleware = (req as Request & { uploadedFile?: UploadedFileRef }).uploadedFile;
  if (fromMiddleware) return fromMiddleware;

  // Backwards-compatible fallback for in-memory multer uploads.
  const file = req.file;
  if (!file) return undefined;
  return {
    tempPath: (file as Express.Multer.File & { path?: string }).path,
    size: file.size,
    mimetype: file.mimetype,
    originalname: file.originalname,
  };
};

const cleanupTempFile = async (tempPath?: string): Promise<void> => {
  if (!tempPath) return;
  try {
    await unlink(tempPath);
  } catch {
    // Best-effort cleanup; ignore missing files.
  }
};

const readFileBuffer = async (file: UploadedFileRef): Promise<Buffer> => {
  if (file.tempPath) {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(file.tempPath as string);
      stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return Buffer.concat(chunks);
  }
  if (reqFileBuffer(file)) return reqFileBuffer(file) as Buffer;
  throw badRequest('File content unavailable');
};

// Helper to support legacy in-memory buffers attached to the ref.
const reqFileBuffer = (file: UploadedFileRef): Buffer | undefined =>
  (file as UploadedFileRef & { buffer?: Buffer }).buffer;

const isImage = (mimetype: string): boolean => mimetype.startsWith('image/');
const isPdf = (mimetype: string): boolean => mimetype === 'application/pdf';

export const upload = async (req: Request, res: Response): Promise<void> => {
  const file = getUploadedFile(req);
  if (!file) throw badRequest('No file provided');

  const result = uploadFileSchema.safeParse({ mimetype: file.mimetype, size: file.size });
  if (!result.success) {
    await cleanupTempFile(file.tempPath);
    const firstError = result.error.errors[0];
    throw badRequest(firstError ? firstError.message : 'Invalid file');
  }

  let cid: string | undefined;

  try {
    if (isImage(file.mimetype)) {
      // Images need the full file: sanitise, validate dimensions, hash.
      const buffer = await readFileBuffer(file);
      const sniffed = sniffContentType(buffer);
      if (!sniffed || !sniffed.startsWith('image/')) {
        throw badRequest('File content does not match declared image type');
      }

      const sanitized = await sanitizeImage(buffer);
      await validateImageDimensions(sanitized.buffer, file.mimetype);

      const perceptualHash = await computePerceptualHash(sanitized.buffer);
      const match = await checkPerceptualDenylist(perceptualHash, PERCEPTUAL_HAMMING_THRESHOLD);
      if (match) {
        await recordPerceptualAudit({
          perceptualHash,
          matchedHash: match.hash,
          distance: match.distance,
          originalname: file.originalname,
          mimetype: file.mimetype,
          size: file.size,
        });
        throw badRequest('Upload rejected: matches a denylisted image');
      }

      cid = await pinFile(sanitized.buffer, file.originalname);

      await pool.query(
        `INSERT INTO upload_perceptual_hashes (cid, perceptual_hash, created_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (cid) DO UPDATE SET perceptual_hash = EXCLUDED.perceptual_hash`,
        [cid, perceptualHash],
      );
    } else if (isPdf(file.mimetype)) {
      // PDFs need the full file for structural validation.
      const buffer = await readFileBuffer(file);
      const sniffed = sniffContentType(buffer);
      if (sniffed !== 'application/pdf') {
        throw badRequest('File content does not match declared PDF type');
      }
      await validatePdf(buffer);
      cid = await pinFile(buffer, file.originalname);
    } else {
      // Non-image/non-PDF: stream directly to Kubo without buffering.
      if (!file.stream) {
        throw badRequest('File stream unavailable');
      }
      cid = await pinFileStream(file.stream, file.originalname, file.size);
    }

    res.json({ cid });
  } catch (err) {
    if (cid) {
      await unpinFile(cid).catch(() => undefined);
    }
    throw err;
  } finally {
    await cleanupTempFile(file.tempPath);
  }
};

// Re-exported for tests that exercise the hashing helper directly.
export { createHash };
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>