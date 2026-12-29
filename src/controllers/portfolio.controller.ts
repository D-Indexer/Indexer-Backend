import type { RequestHandler } from 'express';
import * as portfolioService from '../services/portfolio';
import type { PortfolioService } from '../services/portfolio';
import { resolveUrl, type IpfsService } from '../services/ipfs';
import { atLedgerQuerySchema, stellarAddressSchema } from '../validation/schemas';
import { notFound } from '../http/errors';
import { parseOrBadRequest } from '../http/parse';
import { conditionalGet, NO_CACHE, resourceEtag, type CachePolicy } from '../middleware/conditionalGet';

export interface PortfolioController {
  getByAddress: RequestHandler;
  getMetadata: RequestHandler;
}

export function createPortfolioController(
  service: PortfolioService,
  ipfs: Pick<IpfsService, 'resolveUrl'> = { resolveUrl },
  cachePolicy: CachePolicy = NO_CACHE
): PortfolioController {
  return {
    async getByAddress(req, res) {
      const address = parseOrBadRequest(stellarAddressSchema, req.params['address']);
      const { atLedger } = parseOrBadRequest(atLedgerQuerySchema, req.query ?? {});

      const portfolio = await (atLedger === undefined
        ? service.getPortfolio(address)
        : service.getPortfolio(address, atLedger));
      if (!portfolio) throw notFound('Portfolio not found');
      if (conditionalGet(resourceEtag(portfolio.updatedAt), portfolio.updatedAt, req, res, cachePolicy)) {
        return;
      }
      res.json(portfolio);
    },

    /** ERC-721 metadata; the contract keys portfolios by owner, so the token id is the owner address. */
    async getMetadata(req, res) {
      const owner = parseOrBadRequest(stellarAddressSchema, req.params['tokenId']);
      const portfolio = await service.getPortfolio(owner);
      if (!portfolio) throw notFound('Token not found');
      const image = portfolio.ipfsCid === null ? null : await ipfs.resolveUrl(portfolio.ipfsCid);
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json(portfolioService.portfolioMetadata(portfolio, image));
    },
  };
}

export const { getByAddress, getMetadata } = createPortfolioController(portfolioService);
