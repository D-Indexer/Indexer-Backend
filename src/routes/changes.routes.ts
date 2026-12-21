import { Router } from 'express';

const router = Router();

/** GET /changes — recent admin / state changes. */
router.get('/', (_req, res) => {
  res.json({ changes: [] });
});

export default router;
