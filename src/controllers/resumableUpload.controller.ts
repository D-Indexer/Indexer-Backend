import type { Request, RequestHandler } from 'express';
import { badRequest } from '../http/errors';
import type { ResumableUploads } from '../services/resumableUpload';

export interface ResumableUploadController {
  create: RequestHandler;
  head: RequestHandler;
  patch: RequestHandler;
  complete: RequestHandler;
}

function integerHeader(req: Request, name: string): number {
  const value = req.header(name);
  if (value === undefined || !/^\d{1,15}$/.test(value)) {
    throw badRequest(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

/** tus `Upload-Metadata`: comma-separated `key base64(value)` pairs. */
function parseMetadata(header: string | undefined): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const pair of (header ?? '').split(',')) {
    const [key, value = ''] = pair.trim().split(' ');
    if (key) metadata[key] = Buffer.from(value, 'base64').toString('utf8');
  }
  return metadata;
}

const uploadId = (req: Request) => String(req.params['id'] ?? '');

/** HTTP side of the resumable upload protocol; mount under one base path. */
export function createResumableUploadController(uploads: ResumableUploads): ResumableUploadController {
  return {
    async create(req, res) {
      const size = integerHeader(req, 'Upload-Length');
      const metadata = parseMetadata(req.header('Upload-Metadata'));
      const upload = await uploads.createUpload({
        size,
        filename: metadata['filename'] ?? '',
        contentType: metadata['filetype'] ?? '',
      });
      res.setHeader('Location', `${req.baseUrl}/${upload.id}`);
      res.setHeader('Upload-Offset', '0');
      res.status(201).json({ id: upload.id });
    },

    async head(req, res) {
      const upload = await uploads.getUpload(uploadId(req));
      res.setHeader('Upload-Offset', String(upload.offset));
      res.setHeader('Upload-Length', String(upload.size));
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).end();
    },

    async patch(req, res) {
      if (!req.is('application/offset+octet-stream')) {
        throw badRequest('Content-Type must be application/offset+octet-stream');
      }
      const upload = await uploads.appendChunk(uploadId(req), integerHeader(req, 'Upload-Offset'), req);
      res.setHeader('Upload-Offset', String(upload.offset));
      res.status(204).end();
    },

    async complete(req, res) {
      res.json(await uploads.completeUpload(uploadId(req)));
    },
  };
}
