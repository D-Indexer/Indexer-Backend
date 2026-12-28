import { Router } from 'express';
import { item, limitOf, list, lookup, type Dependencies } from './collections';
import { cidSchema, stellarAddressSchema } from '../validation/schemas';
import { validateManifest } from '../validation/manifest';
import { badRequest, notFound } from '../http/errors';

function address(input: string) {
  const result = stellarAddressSchema.safeParse(input);
  if (!result.success) throw badRequest('Invalid Stellar address');
  return result.data;
}

export function createPortfolioRoutes({ db }: Dependencies): Router {
  const router = Router();
  router.get('/', list(db, 'portfolios'));
  router.post('/lookup', lookup(db, 'portfolios'));
  router.post('/validate', (req, res) => {
    const { valid, errors } = validateManifest(req.body);
    if (valid) res.json({ valid, schemaVersion: 1 });
    else
      res
        .status(422)
        .json({
          error: 'Manifest validation failed',
          valid,
          schemaVersion: req.body?.schemaVersion,
          errors,
          requestId: req.id,
        });
  });
  router.get('/by-cid/:cid', async (req, res) => {
    const parsed = cidSchema.safeParse(req.params.cid);
    if (!parsed.success) throw badRequest('Invalid CID');
    const cid = parsed.data.canonical;
    const { rows: current } = await db.query(
      `SELECT owner,template_id::float8 AS "templateId",updated_at AS "updatedAt"
        FROM portfolios WHERE cid_normalized=$1 OR ipfs_cid IN ($1,$2) ORDER BY owner`,
      [cid, parsed.data.input]
    );
    if (req.query.includeHistorical === 'false') {
      res.json({ cid, current });
      return;
    }
    const { rows: historical } = await db.query(
      `SELECT v.owner,v.version,v.at FROM portfolio_versions v
      WHERE (v.cid_normalized=$1 OR v.ipfs_cid IN ($1,$2))
      AND NOT EXISTS(SELECT 1 FROM portfolios p WHERE p.owner=v.owner AND (p.cid_normalized=$1 OR p.ipfs_cid IN ($1,$2)))
      ORDER BY v.owner,v.version DESC`,
      [cid, parsed.data.input]
    );
    res.json({ cid, current, historical });
  });
  router.get('/:address/versions', async (req, res) => {
    const owner = address(req.params.address);
    const limit = limitOf(req.query.limit);
    const cursor = req.query.cursor;
    if (
      cursor !== undefined &&
      (typeof cursor !== 'string' || !/^[1-9]\d*$/.test(cursor) || Number(cursor) > 2147483647)
    )
      throw badRequest('Invalid cursor');
    const { rows } = await db.query(
      `SELECT version,ipfs_cid AS "ipfsCid",template_id::float8 AS "templateId",from_ledger AS ledger,at
      FROM portfolio_versions WHERE owner=$1 AND ($2::int IS NULL OR version<$2)
      ORDER BY version DESC LIMIT $3`,
      [owner, cursor, limit + 1]
    );
    if (!rows.length && !(await db.query('SELECT 1 FROM portfolios WHERE owner=$1', [owner])).rowCount)
      throw notFound('Portfolio not found');
    res.json({
      versions: rows.slice(0, limit),
      nextCursor: rows.length > limit ? String(rows[limit - 1].version) : null,
    });
  });
  router.get('/:address', async (req, res) => {
    const { rows } = await db.query('SELECT * FROM portfolios WHERE owner=$1', [address(req.params.address)]);
    if (!rows.length) throw notFound('Portfolio not found');
    res.json(item(rows[0]));
  });
  return router;
}
export default createPortfolioRoutes;
