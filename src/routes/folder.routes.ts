import { Router } from 'express';
import { createFolderController } from '../controllers/folder.controller';
import { attachMethodNotAllowed } from '../middleware/methodNotAllowed';
import type { CachePolicy } from '../middleware/conditionalGet';
import type { FolderService } from '../services/folder';

export interface FolderRoutesDeps {
  folders: FolderService;
  cachePolicy: CachePolicy;
}

export function createFolderRoutes(deps: FolderRoutesDeps): Router {
  const router = Router();
  const ctrl = createFolderController(deps.folders, deps.cachePolicy);

  // Express 5 note: named params like /:address are supported as-is.
  // Future wildcard routes must use the new path-to-regexp syntax, e.g. '/*splat'
  // (the legacy '*' / ':param*' forms are no longer valid in Express 5).
  router.get('/name/:name', ctrl.getByName);
  router.get('/:address', ctrl.getByAddress);

  attachMethodNotAllowed(router);

  return router;
}
