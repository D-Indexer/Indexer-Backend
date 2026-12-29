import type { AppEnv } from '../config/env';
import { badRequest, HttpError } from '../http/errors';
import { parseOrBadRequest } from '../http/parse';
import { sniffContentType, validateImageDimensions } from '../validation/fileType';
import { validatePdf } from '../validation/pdf';
import { uploadFileSchema } from '../validation/schemas';
import { cidV1RawSha256, SINGLE_BLOCK_BYTES } from './cid';
import { sanitiseFilename } from './filename';
import { sanitizeImage, type SanitizableMimeType } from './imageSanitize';
import type { IpfsService } from './ipfs';

export type UploadLimits = Pick<
  AppEnv,
  'UPLOAD_MAX_IMAGE_PIXELS' | 'UPLOAD_MAX_IMAGE_SIDE' | 'PDF_PARSE_TIMEOUT_MS'
>;

export interface UploadPipelineDeps {
  ipfs: Pick<IpfsService, 'pinFile'>;
  isCidDenylisted: (cid: string) => Promise<boolean>;
}

export interface UploadedFile {
  buffer: Buffer;
  /** Content type declared by the client. */
  mimetype: string;
  originalname: string;
  size: number;
}

export interface PreparedFile {
  name: string;
  buffer: Buffer;
}

/** `contentRemoved` is only present, as true, when the content was taken down. */
export type PinnedFile = { cid: string; contentRemoved?: true };

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};

/**
 * Validate one uploaded file and return what to pin: images lose their
 * metadata (EXIF can hold the owner's location), PDFs are passed through.
 */
export async function prepareFile(file: UploadedFile, limits: UploadLimits): Promise<PreparedFile> {
  const { mimetype } = parseOrBadRequest(uploadFileSchema, { mimetype: file.mimetype, size: file.size });
  if (sniffContentType(file.buffer) !== mimetype) {
    throw badRequest('File content does not match its declared type');
  }
  const name = sanitiseFilename(file.originalname, EXTENSIONS[mimetype]);

  if (mimetype === 'application/pdf') {
    const result = await validatePdf(file.buffer, limits.PDF_PARSE_TIMEOUT_MS);
    if (!result.ok) throw badRequest(result.message);
    return { name, buffer: file.buffer };
  }

  const dimensionError = validateImageDimensions(file.buffer, {
    maxPixels: limits.UPLOAD_MAX_IMAGE_PIXELS,
    maxSide: limits.UPLOAD_MAX_IMAGE_SIDE,
  });
  if (dimensionError) throw badRequest(dimensionError);
  try {
    return { name, buffer: await sanitizeImage(file.buffer, mimetype as SanitizableMimeType) };
  } catch {
    throw badRequest('Image could not be decoded');
  }
}

/** Refuse taken-down content. Its CID is only known before pinning when it fits in a single block. */
export async function rejectRemovedContent(
  buffer: Buffer,
  isCidDenylisted: UploadPipelineDeps['isCidDenylisted']
): Promise<void> {
  if (buffer.byteLength > SINGLE_BLOCK_BYTES) return;
  if (await isCidDenylisted(cidV1RawSha256(buffer))) {
    throw new HttpError(451, 'Content unavailable for legal reasons', true);
  }
}

/** The whole path of one file: validate, sanitise, check the denylist, pin. */
export async function validateAndPin(
  file: UploadedFile,
  deps: UploadPipelineDeps,
  limits: UploadLimits
): Promise<PinnedFile> {
  const { name, buffer } = await prepareFile(file, limits);
  await rejectRemovedContent(buffer, deps.isCidDenylisted);
  const cid = await deps.ipfs.pinFile(buffer, name);
  return (await deps.isCidDenylisted(cid)) ? { cid, contentRemoved: true } : { cid };
}
