/** Postgres-backed tests of the operator tables: CID denylist, moderation and upload quotas. */
import type { Pool } from 'pg';
import { addEntry, listAudit, listEntries, removeEntry } from '../cli/denylist';
import { createDbQuotaStore, type UploadReservation } from '../middleware/uploadQuota';
import { isCidDenylisted } from '../services/cidDenylist';
import { ModerationService } from '../services/moderation.service';
import { createWorkerPool, describeDb, setupWorkerSchema, teardownWorkerSchema } from './testUtils';

// Applying the schema takes longer than Jest's default 5 s on a loaded machine.
jest.setTimeout(60_000);

describeDb('operator tables against Postgres', () => {
  let pool: Pool;

  beforeAll(async () => {
    await setupWorkerSchema();
    pool = createWorkerPool();
  });

  afterAll(async () => {
    await pool.end();
    await teardownWorkerSchema();
  });

  it('denylists every form of a CID, removes it again, and audits both', async () => {
    const v0 = 'QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o';
    const v1 = 'bafybeicg2rebjoofv4kbyovkw7af3rpiitvnl6i7ckcywaq6xjcxnc2mby';
    await addEntry({ identifier: v0, reason: 'abuse', reference: 'case-1', actor: 'ops' }, pool);

    await expect(isCidDenylisted(v0, pool)).resolves.toBe(true);
    await expect(isCidDenylisted(v1, pool)).resolves.toBe(true);
    expect(await listEntries({}, pool)).toMatchObject([{ reason: 'abuse', reference: 'case-1' }]);

    await expect(removeEntry({ identifier: v1, actor: 'ops' }, pool)).resolves.toBe(true);
    await expect(isCidDenylisted(v0, pool)).resolves.toBe(false);
    expect((await listAudit({}, pool)).map((row) => row.action).sort()).toEqual(['add', 'remove']);
  });

  it('sets, replaces and clears moderation state with an audit trail', async () => {
    const service = new ModerationService(pool);
    await service.setModeration('folder', 'a.folder', 'flagged', 'check', 'ops');
    await service.setModeration('folder', 'a.folder', 'hidden', 'spam', 'ops');

    expect(await service.listModeration('folder')).toMatchObject([
      { entityKey: 'a.folder', state: 'hidden', reason: 'spam' },
    ]);
    expect(await service.listModeration('template')).toEqual([]);

    await service.clearModeration('folder', 'a.folder', 'ops');
    expect(await service.listModeration()).toEqual([]);
    expect((await service.listAudit('folder', 'a.folder')).map((row) => row.action)).toEqual([
      'clear',
      'set',
      'set',
    ]);
  });

  it('counts uploads atomically and refuses blocked content', async () => {
    const store = createDbQuotaStore(pool);
    const upload: UploadReservation = {
      clientHash: 'client',
      contentHash: 'ok',
      day: '2026-01-01',
      bytes: 10,
      files: 1,
      maxBytes: 1_000,
      maxFiles: 3,
    };

    const results = await Promise.all(Array.from({ length: 5 }, () => store.reserve(upload)));
    expect(results.filter((result) => result === 'reserved')).toHaveLength(3);
    expect(results.filter((result) => result === 'quota_exceeded')).toHaveLength(2);

    await pool.query("INSERT INTO content_blocklist (content_hash) VALUES ('bad')");
    await expect(store.reserve({ ...upload, clientHash: 'other', contentHash: 'bad' })).resolves.toBe(
      'blocked'
    );
  });
});
