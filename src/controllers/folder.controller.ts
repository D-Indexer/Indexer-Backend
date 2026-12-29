import type { RequestHandler } from 'express';
import * as folderService from '../services/folder';
import type { FolderService } from '../services/folder';
import { atLedgerQuerySchema, folderNameSchema, stellarAddressSchema } from '../validation/schemas';
import { notFound } from '../http/errors';
import { parseOrBadRequest } from '../http/parse';
import { conditionalGet, NO_CACHE, resourceEtag, type CachePolicy } from '../middleware/conditionalGet';

export interface FolderController {
  getByAddress: RequestHandler;
  getByName: RequestHandler;
}

export function createFolderController(
  service: Pick<FolderService, 'getFolderByAddress' | 'getFolderByName'>,
  cachePolicy: CachePolicy = NO_CACHE
): FolderController {
  return {
    async getByAddress(req, res) {
      const address = parseOrBadRequest(stellarAddressSchema, req.params['address']);
      const { atLedger } = parseOrBadRequest(atLedgerQuerySchema, req.query ?? {});

      const folder = await (atLedger === undefined
        ? service.getFolderByAddress(address)
        : service.getFolderByAddress(address, atLedger));
      if (!folder) throw notFound('Folder not found');
      if (conditionalGet(resourceEtag(folder.updatedAt), folder.updatedAt, req, res, cachePolicy)) return;
      res.json(folder);
    },

    async getByName(req, res) {
      const name = parseOrBadRequest(folderNameSchema, req.params['name']);
      const { atLedger } = parseOrBadRequest(atLedgerQuerySchema, req.query ?? {});

      const folder = await (atLedger === undefined
        ? service.getFolderByName(name)
        : service.getFolderByName(name, atLedger));
      if (!folder) throw notFound('Folder not found');
      if (conditionalGet(resourceEtag(folder.updatedAt), folder.updatedAt, req, res, cachePolicy)) return;
      res.json(folder);
    },
  };
}

export const { getByAddress, getByName } = createFolderController(folderService);
