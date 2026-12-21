import { Router } from 'express';

const router = Router();

/** GET /events — paginated contract event log. */
router.get('/', (_req, res) => {
  res.json({ events: [] });
});

export default router;
