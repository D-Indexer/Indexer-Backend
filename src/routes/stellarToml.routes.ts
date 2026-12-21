import { Router } from 'express';

const router = Router();

/**
 * GET /.well-known/stellar.toml — CORS-enabled TOML descriptor.
 * Mounted at root so the full path resolves correctly.
 */
router.get('/stellar.toml', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send('# stellar.toml\nVERSION = "2.0.0"\n');
});

export default router;
