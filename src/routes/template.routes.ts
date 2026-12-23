import { Router } from 'express';
import { createTemplateController } from '../controllers/template.controller';
import type { CachePolicy } from '../middleware/conditionalGet';
import type { TemplateService } from '../services/template';

export interface TemplateRoutesDeps {
  templates: TemplateService;
  cachePolicy: CachePolicy;
}

export function createTemplateRoutes(deps: TemplateRoutesDeps): Router {
  const router = Router();
  const ctrl = createTemplateController(deps.templates, deps.cachePolicy);

  router.get('/', ctrl.list);
  router.get('/:id', ctrl.getOne);

  return router;
}
