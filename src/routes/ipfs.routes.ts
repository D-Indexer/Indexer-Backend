import { Router } from 'express';

const router = Router();

/**
 * GET /ipfs/:cid/*splat
 *
 * Express 5 / path-to-regexp v8 requires named wildcards.
 * `req.params.splat` is an array of path segments after the CID.
 *
 * Example: GET /ipfs/bafkreiabc.../a/b/c.png
 *   req.params.cid   = 'bafkreiabc...'
 *   req.params.splat = ['a/b/c.png']
 */
router.get('/:cid/*splat', (req, res) => {
  const { cid } = req.params;
  const splat = Array.isArray(req.params.splat) ? req.params.splat.join('/') : (req.params.splat ?? '');
  res.json({ cid, path: splat });
});

export default router;
