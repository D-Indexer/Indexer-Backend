import { Request, Response } from 'express';
import * as templateService from '../services/template';
import { badRequest, notFound } from '../http/errors';
import { sendSerialized } from '../http/serialize';
import { serializeTemplate, serializeTemplateList } from '../validation/responseSchemas';
import { templateIdSchema } from '../validation/schemas';

export const list = async (_req: Request, res: Response): Promise<void> => {
  const templates = await templateService.listTemplates();
  const newest = templates.reduce<Date | null>(
    (acc, template) => (acc === null || template.registeredAt > acc ? template.registeredAt : acc),
    null
  );
  conditionalGet(
    collectionEtag(templates.map((template) => ({ marker: template.registeredAt }))),
    newest,
    req,
    res
  );
  sendSerialized(res, serializeTemplateList, templates);
};

export const getOne = async (req: Request, res: Response): Promise<void> => {
  const rawId = req.params.id;
  if (rawId === undefined) throw badRequest('Template id is required');

  const parsed = templateIdSchema.safeParse(rawId);
  if (!parsed.success) {
    const firstIssue = parsed.error.errors[0];
    throw badRequest(firstIssue ? firstIssue.message : 'Invalid template id');
  }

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
  conditionalGet(resourceEtag(template.registeredAt), template.registeredAt, req, res);
  sendSerialized(res, serializeTemplate, template);
};
