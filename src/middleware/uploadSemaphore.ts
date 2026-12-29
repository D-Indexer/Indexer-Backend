import type { RequestHandler } from 'express';

export interface UploadSemaphore {
  middleware: RequestHandler;
  /** Upload slots currently in use. */
  active(): number;
}

/**
 * Bounds the number of concurrent in-memory uploads. Each upload buffers up to
 * 10 MB (`multer.memoryStorage()`) and is then copied into a `Blob`, so
 * unbounded concurrency can exhaust the heap and get the container OOM-killed.
 *
 * Mount it *before* multer: when saturated the request is answered with `503`
 * and `Retry-After`, and the connection closed, without reading the body. Each
 * app builds its own semaphore, so its limit and count are never shared.
 */
export function createUploadSemaphore(maxConcurrent: number): UploadSemaphore {
  let active = 0;

  return {
    active: () => active,
    middleware(req, res, next) {
      if (active >= maxConcurrent) {
        res.setHeader('Retry-After', '1');
        res.setHeader('Connection', 'close');
        res.status(503).json({
          error: 'Too many concurrent uploads',
          message: 'Server is busy processing uploads. Please retry shortly.',
          requestId: req.id,
        });
        return;
      }

      active += 1;
      // 'close' always follows 'finish', and also fires when the client disconnects.
      res.once('close', () => {
        active -= 1;
      });
      next();
    },
  };
}
