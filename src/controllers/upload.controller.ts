import type { RequestHandler } from 'express';
import { getEnv, type AppEnv } from '../config/env';
import { badRequest } from '../http/errors';
import { isCidDenylisted } from '../services/cidDenylist';
import { ipfsServiceFromEnv, pinFile, type BundleFile, type IpfsService } from '../services/ipfs';
import {
  prepareFile,
  rejectRemovedContent,
  validateAndPin,
  type UploadLimits,
} from '../services/uploadPipeline';
import { validateManifest } from '../validation/manifest';

export interface UploadControllerDeps {
  ipfs: Pick<IpfsService, 'pinFile' | 'pinBundle'>;
  isCidDenylisted: (cid: string) => Promise<boolean>;
  /** Read per request, so the controller can be built before configuration is loaded. */
  limits: () => UploadLimits & Pick<AppEnv, 'UPLOAD_BUNDLE_MAX_FILES' | 'UPLOAD_BUNDLE_MAX_BYTES'>;
}

export interface UploadController {
  upload: RequestHandler;
  uploadBundle: RequestHandler;
}

function parseManifest(raw: unknown): unknown {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw badRequest('Manifest is not valid JSON');
  }
}

export function createUploadController(deps: UploadControllerDeps): UploadController {
  return {
    async upload(req, res) {
      const { file } = req;
      if (!file) throw badRequest('No file provided');

      res.json(await validateAndPin(file, deps, deps.limits()));
    },

    async uploadBundle(req, res) {
      const limits = deps.limits();
      const files = Array.isArray(req.files) ? req.files : [];
      if (files.length === 0) throw badRequest('No files provided');
      if (files.length > limits.UPLOAD_BUNDLE_MAX_FILES) {
        throw badRequest(`A bundle can have at most ${limits.UPLOAD_BUNDLE_MAX_FILES} files`);
      }
      if (files.reduce((sum, file) => sum + file.size, 0) > limits.UPLOAD_BUNDLE_MAX_BYTES) {
        throw badRequest(`A bundle can have at most ${limits.UPLOAD_BUNDLE_MAX_BYTES} bytes`);
      }

      // Everything is checked before anything is pinned.
      const bundle: BundleFile[] = [];
      const paths = new Set(['manifest.json']);
      for (const file of files) {
        const { name, buffer } = await prepareFile(file, limits);
        if (paths.has(name)) throw badRequest(`Duplicate file name in bundle: ${name}`);
        paths.add(name);
        await rejectRemovedContent(buffer, deps.isCidDenylisted);
        bundle.push({ path: name, buffer });
      }

      const manifest = parseManifest((req.body as { manifest?: unknown } | undefined)?.manifest);
      const result = validateManifest(manifest);
      if (!result.valid) throw badRequest('Portfolio manifest validation failed', result.errors);

      res.json(
        await deps.ipfs.pinBundle([
          { path: 'manifest.json', buffer: Buffer.from(JSON.stringify(manifest)) },
          ...bundle,
        ])
      );
    },
  };
}

export const { upload, uploadBundle } = createUploadController({
  ipfs: {
    pinFile: (buffer, filename) => pinFile(buffer, filename),
    pinBundle: (files) => ipfsServiceFromEnv(getEnv()).pinBundle(files),
  },
  isCidDenylisted: (cid) => isCidDenylisted(cid),
  limits: getEnv,
});

// Re-export for consumers that import from this module
export { ALLOWED_UPLOAD_TYPES };
