import type { RequestHandler } from 'express';
import * as templateService from '../services/template';
import type { TemplateService } from '../services/template';
import { notFound } from '../http/errors';
import { parseOrBadRequest } from '../http/parse';
import {
  collectionEtag,
  conditionalGet,
  NO_CACHE,
  resourceEtag,
  type CachePolicy,
} from '../middleware/conditionalGet';
import { atLedgerQuerySchema, templateIdSchema } from '../validation/schemas';

export interface TemplateController {
  list: RequestHandler;
  getOne: RequestHandler;
}

export function createTemplateController(
  service: TemplateService,
  cachePolicy: CachePolicy = NO_CACHE
): TemplateController {
  return {
    async list(req, res) {
      const templates = await service.listTemplates();
      const newest = templates.reduce<Date | null>(
        (acc, template) => (acc === null || template.registeredAt > acc ? template.registeredAt : acc),
        null
      );
      const etag = collectionEtag(templates.map((template) => ({ marker: template.registeredAt })));
      if (conditionalGet(etag, newest, req, res, cachePolicy)) return;
      res.json(templates);
    },

    async getOne(req, res) {
      const id = parseOrBadRequest(templateIdSchema, req.params['id']);
      const { atLedger } = parseOrBadRequest(atLedgerQuerySchema, req.query ?? {});

      const template = await (atLedger === undefined
        ? service.getTemplate(id)
        : service.getTemplate(id, atLedger));
      if (!template) throw notFound('Template not found');
      const { registeredAt } = template;
      if (conditionalGet(resourceEtag(registeredAt), registeredAt, req, res, cachePolicy)) return;
      res.json(template);
    },
  };
}

export const { list, getOne } = createTemplateController(templateService);
