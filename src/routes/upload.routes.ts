import { Router } from 'express';
import multer from 'multer';
import { createUploadController, type UploadControllerDeps } from '../controllers/upload.controller';
import { createUploadSemaphore } from '../middleware/uploadSemaphore';
import { MAX_UPLOAD_BYTES } from '../validation/schemas';

export interface UploadRoutesDeps extends UploadControllerDeps {
  /** Uploads buffered in memory at the same time; more are answered with 503. */
  maxConcurrent: number;
}

export function createUploadRoutes(deps: UploadRoutesDeps): Router {
  const router = Router();
  const ctrl = createUploadController(deps);
  const semaphore = createUploadSemaphore(deps.maxConcurrent);
  const parseFile = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 10, parts: 11 },
  });

  router.post('/', semaphore.middleware, parseFile.single('file'), ctrl.upload);

  return router;
}
