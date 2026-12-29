import { Router } from 'express';
import { createPortfolioController } from '../controllers/portfolio.controller';
import type { PortfolioRoutesDeps } from './portfolio.routes';

export function createNftRoutes(deps: PortfolioRoutesDeps): Router {
  const router = Router();
  const ctrl = createPortfolioController(deps.portfolios, deps.ipfs, deps.cachePolicy);

  router.get('/:tokenId/metadata', ctrl.getMetadata);

  return router;
}
