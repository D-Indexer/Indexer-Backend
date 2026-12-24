import { Request, Response } from 'express';
import * as templateService from '../services/template';
import { badRequest, notFound } from '../http/errors';
import { templateIdSchema } from '../validation/schemas';
import { collectionEtag, conditionalGet, resourceEtag } from '../middleware/conditionalGet';
import { parseSparseFields, projectCollection, projectFields } from '../http/sparseFields';

export const list = async (req: Request, res: Response): Promise<void> => {
  const sparse = parseSparseFields('template', req.query as Record<string, unknown>);
  const templates = await templateService.listTemplates();
  const newest = templates.reduce<Date | null>(
    (acc, template) => (acc === null || template.registeredAt > acc ? template.registeredAt : acc),
    null
  );
  conditionalGet(
    collectionEtag(
      templates.map((template) => ({ marker: template.registeredAt })),
      sparse.cacheKey,
    ),
    newest,
    req,
    res
  );
  if (res.writableEnded) return;

  const expanded =
    sparse.include.length > 0
      ? await templateService.expandTemplates(templates, sparse.include)
      : templates;
  res.json(projectCollection(expanded as unknown as Record<string, unknown>[], sparse.fields, sparse.include));
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  if (rawId === undefined) throw badRequest('Template id is required');

  const parsed = templateIdSchema.safeParse(rawId);
  if (!parsed.success) {
    const firstIssue = parsed.error.errors[0];
    throw badRequest(firstIssue ? firstIssue.message : 'Invalid template id');
  }

  const sparse = parseSparseFields('template', req.query as Record<string, unknown>);
  const atLedger = parseAtLedger(req.query.atLedger);

  let template;
  try {
    template = await templateService.getTemplate(parsed.data, atLedger);
  } catch (err) {
    if (isOutOfRangeError(err)) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'atLedger is outside the indexed ledger range';
      throw badRequest(message);
    }
    throw err;
  }

  if (!template) throw notFound('Template not found');

  const [expanded] =
    sparse.include.length > 0
      ? await templateService.expandTemplates([template], sparse.include)
      : [template];

  conditionalGet(resourceEtag(template.registeredAt, sparse.cacheKey), template.registeredAt, req, res);
  if (res.writableEnded) return;
  res.json(projectFields(expanded as unknown as Record<string, unknown>, sparse.fields, sparse.include));
};
