import { Request, Response } from 'express';
import * as folderService from '../services/folder';
import { folderNameSchema, stellarAddressSchema } from '../validation/schemas';
import { badRequest, notFound } from '../http/errors';
import { cacheTags } from '../middleware/cacheTags';
import { conditionalGet, resourceEtag } from '../middleware/conditionalGet';
import { parseSparseFields, projectFields } from '../http/sparseFields';

export const getByAddress = async (req: Request, res: Response): Promise<void> => {
  const address = req.params.address;
  const parsed = stellarAddressSchema.safeParse(address);
  if (!parsed.success) {
    const firstError = parsed.error.errors[0];
    throw badRequest(firstError ? firstError.message : 'Invalid address');
  }

  const query = atLedgerQuerySchema.safeParse(req.query);
  if (!query.success) throw badRequest(query.error.errors[0].message);

  const sparse = parseSparseFields('folder', req.query as Record<string, unknown>);

  const folder = await folderService.getFolderByAddress(parsed.data, query.data.atLedger);
  if (!folder) throw notFound('Folder not found');

  const [expanded] =
    sparse.include.length > 0
      ? await folderService.expandFolders([folder], sparse.include)
      : [folder];

  conditionalGet(resourceEtag(folder.updatedAt, sparse.cacheKey), folder.updatedAt, req, res);
  if (res.writableEnded) return;
  res.json(projectFields(expanded as unknown as Record<string, unknown>, sparse.fields, sparse.include));
};

export const getByName = async (req: Request, res: Response): Promise<void> => {
  const name = req.params.name;
  const parsed = folderNameSchema.safeParse(name);
  if (!parsed.success) {
    const firstError = parsed.error.errors[0];
    throw badRequest(firstError ? firstError.message : 'Invalid folder name');
  }

  const query = atLedgerQuerySchema.safeParse(req.query);
  if (!query.success) throw badRequest(query.error.errors[0].message);

  const sparse = parseSparseFields('folder', req.query as Record<string, unknown>);

  const folder = await folderService.getFolderByName(parsed.data, query.data.atLedger);
  if (!folder) throw notFound('Folder not found');

  const [expanded] =
    sparse.include.length > 0
      ? await folderService.expandFolders([folder], sparse.include)
      : [folder];

  conditionalGet(resourceEtag(folder.updatedAt, sparse.cacheKey), folder.updatedAt, req, res);
  if (res.writableEnded) return;
  res.json(projectFields(expanded as unknown as Record<string, unknown>, sparse.fields, sparse.include));
};
