import { Router } from 'express';
import { item, list, lookup, type Dependencies } from './collections';
import { folderNameSchema, stellarAddressSchema } from '../validation/schemas';
import { badRequest, notFound } from '../http/errors';

export function createFolderRoutes({ db }: Dependencies): Router {
  const router = Router();
  router.get('/', list(db, 'folders'));
  router.post('/lookup', lookup(db, 'folders'));
  router.get('/name/:name', async (req, res) => {
    const name = folderNameSchema.safeParse(req.params.name.replace(/\.folder$/i, ''));
    if (!name.success) throw badRequest('Invalid folder name');
    const { rows } = await db.query(
      "SELECT * FROM folders WHERE lower(name) IN ($1,$1 || '.folder') ORDER BY name LIMIT 1",
      [name.data]
    );
    if (!rows.length) throw notFound('Folder not found');
    res.json(item(rows[0]));
  });
  router.get('/:address', async (req, res) => {
    const owner = stellarAddressSchema.safeParse(req.params.address);
    if (!owner.success) throw badRequest('Invalid Stellar address');
    const { rows } = await db.query('SELECT * FROM folders WHERE owner=$1', [owner.data]);
    if (!rows.length) throw notFound('Folder not found');
    res.json(item(rows[0]));
  });
  return router;
}
export default createFolderRoutes;
