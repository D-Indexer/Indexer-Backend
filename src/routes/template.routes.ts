import { Router } from 'express';
import { createTemplateController } from '../controllers/template.controller';
import type { TemplateService } from '../services/template.service';
import { ROUTE_TIMEOUT_BUDGETS, routeTimeout } from '../middleware/routeTimeout';

export interface TemplateRoutesDeps {
  templateService: TemplateService;
}

export function createTemplateRoutes(deps: TemplateRoutesDeps): Router {
  const router = Router();
  const ctrl = createTemplateController({ templateService: deps.templateService });

  router.get('/', routeTimeout(ROUTE_TIMEOUT_BUDGETS['GET /templates'], 'GET /templates'), ctrl.list);
  router.get('/:id', routeTimeout(ROUTE_TIMEOUT_BUDGETS['GET /templates/:id'], 'GET /templates/:id'), ctrl.getOne);

  return router;
}

export default createTemplateRoutes;
