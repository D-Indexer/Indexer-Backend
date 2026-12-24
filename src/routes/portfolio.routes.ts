import { Router } from 'express';
import { createPortfolioController } from '../controllers/portfolio.controller';
import type { PortfolioService } from '../services/portfolio.service';
import { ROUTE_TIMEOUT_BUDGETS, routeTimeout } from '../middleware/routeTimeout';

export interface PortfolioRoutesDeps {
  portfolioService: PortfolioService;
}

export function createPortfolioRoutes(deps: PortfolioRoutesDeps): Router {
  const router = Router();
  const ctrl = createPortfolioController({ portfolioService: deps.portfolioService });

  router.get(
    '/:address',
    routeTimeout(ROUTE_TIMEOUT_BUDGETS['GET /portfolios/:address'], 'GET /portfolios/:address'),
    ctrl.getByAddress,
  );

  return router;
}

export default createPortfolioRoutes;
