import { Request, Response } from 'express';
import * as folderService from '../services/folder';
import { atLedgerQuerySchema, folderNameSchema, stellarAddressSchema } from '../validation/schemas';
import { badRequest, notFound } from '../http/errors';
import { conditionalGet, resourceEtag } from '../middleware/conditionalGet';

function parseAtLedger(req: Request): number | undefined {
  const raw = req.query['atLedger'];
  if (raw === undefined) return undefined;
  const parsed = atLedgerQuerySchema.safeParse(raw);
  if (!parsed.success) throw badRequest(parsed.error.errors[0]?.message ?? 'Invalid atLedger');
  return parsed.data;
}

export const getByAddress = async (req: Request, res: Response): Promise<void> => {
  const address = req.params['address'];
  const parsed = stellarAddressSchema.safeParse(address);
  if (!parsed.success) {
    const firstError = parsed.error.errors[0];
    throw badRequest(firstError ? firstError.message : 'Invalid address');
  }

  const folder = await folderService.getFolderByAddress(
    parsed.data,
    parseAtLedger(req),
    res.locals['network']
  );
  if (!folder) throw notFound('Folder not found');
  conditionalGet(resourceEtag(folder.updatedAt), folder.updatedAt, req, res);
  res.json(folder);
};

export const getByName = async (req: Request, res: Response): Promise<void> => {
  const name = req.params['name'];
  const parsed = folderNameSchema.safeParse(name);
  if (!parsed.success) {
    const firstError = parsed.error.errors[0];
    throw badRequest(firstError ? firstError.message : 'Invalid folder name');
  }

  const folder = await folderService.getFolderByName(parsed.data, parseAtLedger(req), res.locals['network']);
  if (!folder) throw notFound('Folder not found');
  conditionalGet(resourceEtag(folder.updatedAt), folder.updatedAt, req, res);
  res.json(folder);
};
