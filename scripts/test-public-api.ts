import express from 'express';
import { Pool } from 'pg';
import { Keypair } from '@stellar/stellar-base';
import request from 'supertest';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFolderRoutes } from '../src/routes/folder.routes';
import { createPortfolioRoutes } from '../src/routes/portfolio.routes';
import { createHealthRoutes } from '../src/routes/health.routes';

test('public API on PostgreSQL temporary fixtures', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
  t.after(() => db.end());
  const app = express();
  app.use(express.json());
  app.use('/folders', createFolderRoutes({ db }));
  app.use('/portfolios', createPortfolioRoutes({ db }));
  app.use(
    '/health',
    createHealthRoutes({
      db,
      env: {
        HEALTHCHECK_DATABASE_TIMEOUT_MS: 2000,
        INDEXER_STALE_AFTER_MS: 5000,
        IPFS_API_URL: 'http://localhost',
      },
    })
  );
  app.use(
    (
      error: Error & { statusCode?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      void _next;
      res.status(error.statusCode ?? 500).json({ error: error.message });
    }
  );
  t.mock.method(globalThis, 'fetch', async () => new Response('ok'));
  const cid = 'bafkreifwfa7v77kn2om36djjtqiwqykldpady3ytsfbqkqgcrfilhjqtnu';
  const owners = Array.from({ length: 4 }, () => Keypair.random().publicKey()).sort();
  await db.query(`
    CREATE TEMP TABLE indexer_state(network text,key text,value text);
    CREATE TEMP TABLE folders(owner text,name text,claimed_at timestamptz,updated_at timestamptz,template_id int);
    CREATE TEMP TABLE portfolios(owner text,ipfs_cid text,cid_normalized text,minted_at timestamptz,updated_at timestamptz,template_id int);
    CREATE TEMP TABLE hidden_folders(owner text);
    CREATE TEMP TABLE hidden_portfolios(owner text);
    CREATE TEMP TABLE portfolio_versions(owner text,version int,ipfs_cid text,cid_normalized text,template_id int,from_ledger int,at timestamptz);
  `);
  for (const [i, owner] of owners.slice(0, 3).entries()) {
    await db.query("INSERT INTO folders VALUES ($1,$2,'2025-01-01',now(),1)", [owner, 'item' + i]);
    await db.query("INSERT INTO portfolios VALUES ($1,$2,$2,'2025-01-01',now(),1)", [owner, cid]);
  }
  for (const path of ['folders', 'portfolios']) {
    await db.query('INSERT INTO hidden_' + path + ' VALUES ($1)', [owners[0]]);
    const first = await request(app)
      .get('/' + path + '?limit=1')
      .expect(200);
    assert.equal(first.body.items[0].owner, owners[1]);
    const last = await request(app)
      .get('/' + path)
      .query({ cursor: first.body.nextCursor, limit: 1 })
      .expect(200);
    assert.equal(last.body.items[0].owner, owners[2]);
    assert.equal(last.body.nextCursor, null);
    await request(app)
      .get('/' + path + '?cursor=broken')
      .expect(400);
    const batch = await request(app)
      .post('/' + path + '/lookup')
      .send({ addresses: [...owners, owners[0]] })
      .expect(200);
    assert.equal(batch.body[owners[0]].owner, owners[0]);
    assert.equal(batch.body[owners[3]], null);
    await request(app)
      .post('/' + path + '/lookup')
      .send({ addresses: ['invalid'] })
      .expect(400);
  }
  await request(app).get('/folders/name/item0').expect(200);
  await db.query(
    'INSERT INTO portfolio_versions SELECT $1,i,$2,$2,1,10+i,now() FROM generate_series(1,2) i',
    [owners[1], cid]
  );
  const versions = await request(app)
    .get('/portfolios/' + owners[1] + '/versions?limit=1')
    .expect(200);
  assert.equal(versions.body.nextCursor, '2');
  const lookup = await request(app)
    .get('/portfolios/by-cid/' + cid)
    .expect(200);
  assert.equal(lookup.body.current.length, 3);
  await request(app)
    .post('/portfolios/validate')
    .send({ schemaVersion: 1, name: 'Example', items: [{ type: 'image', cid }] })
    .expect(200);
  await request(app).post('/portfolios/validate').send({ schemaVersion: 2 }).expect(422);
  await request(app).get('/health/ready').expect(200);
});
