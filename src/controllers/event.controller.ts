import type { RequestHandler } from 'express';
import type { EventService } from '../services/event';
import { badRequest, notFound } from '../http/errors';
import { parseOrBadRequest } from '../http/parse';
import { eventIdSchema, eventListQuerySchema } from '../validation/schemas';

export interface EventController {
  list: RequestHandler;
  getOne: RequestHandler;
}

export function createEventController(service: EventService): EventController {
  return {
    async list(req, res) {
      const query = parseOrBadRequest(eventListQuerySchema, req.query);
      const { fromLedger, toLedger } = query;
      if (fromLedger !== undefined && toLedger !== undefined && fromLedger > toLedger) {
        throw badRequest('fromLedger must be less than or equal to toLedger');
      }
      res.json(await service.listEvents(query));
    },

    async getOne(req, res) {
      const event = await service.getEvent(parseOrBadRequest(eventIdSchema, req.params['id']));
      if (!event) throw notFound('Event not found');
      res.json(event);
    },
  };
}
