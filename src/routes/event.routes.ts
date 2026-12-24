import { Router } from 'express';
import * as ctrl from '../controllers/event.controller';
import { ROUTE_TIMEOUT_BUDGETS, routeTimeout } from '../middleware/routeTimeout';

const router = Router();

router.get('/', routeTimeout(ROUTE_TIMEOUT_BUDGETS['GET /events'], 'GET /events'), ctrl.list);
router.get('/:id', routeTimeout(ROUTE_TIMEOUT_BUDGETS['GET /events/:id'], 'GET /events/:id'), ctrl.getOne);

export default router;
