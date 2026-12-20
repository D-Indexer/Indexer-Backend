import { Request, Response } from 'express';
import { pinFile } from '../services/ipfs';
import { asyncHandler } from '../middleware/asyncHandler';
import { uploadFileSchema, ALLOWED_UPLOAD_TYPES } from '../validation/schemas';
import { sniffContentType } from '../validation/fileType';
import { validateImageDimensions, ImageDimensionError } from '../validation/imageDimensions';
import { sanitizeFilename } from '../services/filename';
import { getEnv } from '../config/env';
import { badRequest } from '../http/errors';

const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp']);

export const upload = asyncHandler(async (req: Request, res: Response) => {
  const file = req.file;
  if (!file) throw badRequest('No file provided');

  const result = uploadFileSchema.safeParse({ mimetype: file.mimetype, size: file.size });
  if (!result.success) throw badRequest(result.error.errors[0].message);

  if (sniffContentType(file.buffer) !== file.mimetype) {
    throw badRequest('File content does not match its declared type');
  }

  if (IMAGE_TYPES.has(file.mimetype)) {
    const env = getEnv();
    try {
      validateImageDimensions(file.buffer, {
        maxPixels: env.UPLOAD_MAX_IMAGE_PIXELS,
        maxSide: env.UPLOAD_MAX_IMAGE_SIDE,
      });
    } catch (err) {
      if (err instanceof ImageDimensionError) throw badRequest(err.message);
      throw err;
    }
  }

  const safeFilename = sanitizeFilename(file.originalname);
  const cid = await pinFile(file.buffer, safeFilename);
  res.json({ cid });
});

// Re-export for consumers that import from this module
export { ALLOWED_UPLOAD_TYPES };
