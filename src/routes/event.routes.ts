import { Router } from 'express';
import { createEventController } from '../controllers/event.controller';
import type { EventService } from '../services/event';

export function createEventRoutes(deps: { events: EventService }): Router {
  const router = Router();
  const ctrl = createEventController(deps.events);

  router.get('/', ctrl.list);
  router.get('/:id', ctrl.getOne);

  return router;
}
