import { Router } from 'express';

const router = Router();

/** GET /nft/:id — NFT metadata for a minted portfolio. */
router.get('/:id', (_req, res) => {
  res.json({ id: _req.params.id });
});

export default router;
