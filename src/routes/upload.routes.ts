import { Router, Request, Response, NextFunction } from 'express';
import busboy from 'busboy';
import { MAX_UPLOAD_BYTES } from '../validation/schemas';
import type { FeatureFlagChecker } from '../featureFlags';

export interface UploadRoutesDeps {
  ipfs: {
    /**
     * Stream a single uploaded file to Kubo. The implementation must consume
     * `stream` (or abort it) and resolve with the resulting CID and size.
     * `onAbort` is invoked if the route aborts the upload (size/type violation)
     * so the implementation can abort the Kubo request and unpin partial results.
     */
    uploadStream: (input: {
      stream: NodeJS.ReadableStream;
      filename: string;
      mimeType: string;
      sizeLimit: number;
      onAbort: (reason: string) => void;
    }) => Promise<{ cid: string; size: number }>;
  };
  featureFlags: FeatureFlagChecker;
}

const SNIFF_BYTES = 16;
const MAX_FIELDS = 10;
const MAX_PARTS = 11;

// Magic byte signatures for types that require full-file sanitisation.
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF_MAGIC = Buffer.from('GIF8', 'ascii');
const WEBP_RIFF = Buffer.from('RIFF', 'ascii');
const WEBP_WEBP = Buffer.from('WEBP', 'ascii');

type SniffedKind = 'image' | 'pdf' | 'other';

function sniffKind(head: Buffer): SniffedKind {
  if (head.length >= PDF_MAGIC.length && head.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    return 'pdf';
  }
  if (head.length >= PNG_MAGIC.length && head.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    return 'image';
  }
  if (head.length >= JPEG_MAGIC.length && head.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)) {
    return 'image';
  }
  if (head.length >= GIF_MAGIC.length && head.subarray(0, GIF_MAGIC.length).equals(GIF_MAGIC)) {
    return 'image';
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).equals(WEBP_RIFF) &&
    head.subarray(8, 12).equals(WEBP_WEBP)
  ) {
    return 'image';
  }
  return 'other';
}

export function createUploadRoutes(deps: UploadRoutesDeps): Router {
  const router = Router();
=======

  const requireUploadsEnabled = async (
    _req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    try {
      const enabled = await deps.featureFlags.isEnabled('uploads');
      if (!enabled) {
        res.status(503).json({
          error: 'feature_disabled',
          message: 'Uploads are temporarily disabled. Please try again later.',
        });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };

  const handleUpload = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> => {
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
      res.status(400).json({
        error: 'invalid_content_type',
        message: 'Expected a multipart/form-data request.',
      });
      return;
    }

    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        limits: {
          fileSize: MAX_UPLOAD_BYTES,
          files: 1,
          fields: MAX_FIELDS,
          parts: MAX_PARTS,
        },
      });
    } catch {
      res.status(400).json({
        error: 'invalid_multipart',
        message: 'Malformed multipart request.',
      });
      return;
    }

    let responded = false;
    const sendError = (status: number, error: string, message: string): void => {
      if (responded) return;
      responded = true;
      res.status(status).json({ error, message });
    };

    let fileSeen = false;
    let uploadPromise: Promise<{ cid: string; size: number }> | null = null;
    let abortUpload: ((reason: string) => void) | null = null;
    let aborted = false;

    const abortAll = (reason: string): void => {
      if (aborted) return;
      aborted = true;
      if (abortUpload) abortUpload(reason);
      req.unpipe(bb);
      bb.destroy(new Error(reason));
      req.resume();
    };

    bb.on('field', () => {
      // Fields are accepted but ignored; limits are enforced by busboy.
    });

    bb.on('file', (fieldname, file, info) => {
      if (fieldname !== 'file' || fileSeen) {
        file.resume();
        return;
      }
      fileSeen = true;

      const filename = info.filename || 'upload';
      const mimeType = info.mimeType || 'application/octet-stream';

      // Buffer only the first chunk(s) needed to sniff magic bytes, then
      // hand the rest of the stream straight through to Kubo.
      const headChunks: Buffer[] = [];
      let headLength = 0;
      let sniffed = false;
      let pending: Buffer[] = [];
      let totalBytes = 0;

      const startUpload = (): void => {
        sniffed = true;
        const head = Buffer.concat(headChunks);
        const kind = sniffKind(head);
        headChunks.length = 0;

        // Replay the sniffed bytes followed by any chunks that arrived while
        // we were deciding, then continue with the live stream.
        const replay = [...pending];
        pending = [];
        if (head.length > 0) replay.unshift(head);

        let replayIndex = 0;
        const combined = new (require('stream').PassThrough)();

        const pumpReplay = (): void => {
          while (replayIndex < replay.length) {
            const chunk = replay[replayIndex++];
            if (!combined.write(chunk)) {
              combined.once('drain', pumpReplay);
              return;
            }
          }
          file.pipe(combined);
        };
        pumpReplay();

        uploadPromise = deps.ipfs.uploadStream({
          stream: combined,
          filename,
          mimeType,
          sizeLimit: MAX_UPLOAD_BYTES,
          onAbort: (reason) => {
            combined.destroy(new Error(reason));
            file.unpipe(combined);
            file.resume();
          },
        });
        abortUpload = (reason) => {
          combined.destroy(new Error(reason));
          file.unpipe(combined);
          file.resume();
        };

        uploadPromise.catch((err) => {
          if (aborted) return;
          aborted = true;
          file.unpipe(combined);
          file.resume();
          next(err);
        });
      };

      file.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_UPLOAD_BYTES) {
          abortAll('size_limit_exceeded');
          sendError(413, 'file_too_large', 'Uploaded file exceeds the maximum allowed size.');
          return;
        }
        if (!sniffed) {
          headChunks.push(chunk);
          headLength += chunk.length;
          if (headLength >= SNIFF_BYTES) {
            startUpload();
          }
          return;
        }
        if (pending.length > 0) pending.push(chunk);
      });

      file.on('limit', () => {
        abortAll('size_limit_exceeded');
        sendError(413, 'file_too_large', 'Uploaded file exceeds the maximum allowed size.');
      });

      file.on('end', () => {
        if (!sniffed) {
          // File was smaller than the sniff window; start with what we have.
          startUpload();
        }
      });

      file.on('error', (err) => {
        if (aborted) return;
        aborted = true;
        next(err);
      });
    });

    bb.on('filesLimit', () => {
      abortAll('too_many_files');
      sendError(400, 'too_many_files', 'Only a single file may be uploaded.');
    });

    bb.on('fieldsLimit', () => {
      abortAll('too_many_fields');
      sendError(400, 'too_many_fields', 'Too many form fields were provided.');
    });

    bb.on('partsLimit', () => {
      abortAll('too_many_parts');
      sendError(400, 'too_many_parts', 'Too many multipart parts were provided.');
    });

    bb.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      if (!res.headersSent) {
        sendError(400, 'invalid_multipart', 'Malformed multipart request.');
      } else {
        next(err);
      }
    });

    bb.on('close', () => {
      if (aborted) return;
      if (!fileSeen) {
        sendError(400, 'no_file', 'No file was provided in the request.');
        return;
      }
      if (!uploadPromise) {
        sendError(400, 'no_file', 'No file was provided in the request.');
        return;
      }
      uploadPromise
        .then((result) => {
          if (responded) return;
          responded = true;
          res.status(201).json(result);
        })
        .catch((err) => {
          if (responded) return;
          next(err);
        });
    });

    req.on('aborted', () => {
      abortAll('client_aborted');
    });

    req.pipe(bb);
  };

  router.post('/', requireUploadsEnabled, handleUpload);

  return router;
}

export default createUploadRoutes;
