import { Router } from 'express';

const router = Router();

/**
 * GET /federation — Stellar federation protocol endpoint.
 * Resolves folder names to Stellar addresses.
 */
router.get('/', (_req, res) => {
  res.json({ stellar_address: null });
});

export default router;
