import { Router } from 'express';
import { createPortfolioController } from '../controllers/portfolio.controller';
import type { CachePolicy } from '../middleware/conditionalGet';
import type { IpfsService } from '../services/ipfs';
import type { PortfolioService } from '../services/portfolio';

export interface PortfolioRoutesDeps {
  portfolios: PortfolioService;
  ipfs: Pick<IpfsService, 'resolveUrl'>;
  cachePolicy: CachePolicy;
}

export function createPortfolioRoutes(deps: PortfolioRoutesDeps): Router {
  const router = Router();
  const ctrl = createPortfolioController(deps.portfolios, deps.ipfs, deps.cachePolicy);

  router.get('/:address', ctrl.getByAddress);

  return router;
}
