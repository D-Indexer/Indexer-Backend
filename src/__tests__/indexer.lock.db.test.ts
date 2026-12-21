import { Client } from 'pg';
import { holdsIndexerLock, tryLockIndexer, unlockIndexer } from '../indexer/lock';

const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const describeDb = connectionString ? describe : describe.skip;

describeDb('indexer advisory lock (postgres)', () => {
  let first: Client;
  let second: Client;

  beforeAll(async () => {
    first = new Client({ connectionString });
    second = new Client({ connectionString });
    await first.connect();
    await second.connect();
  });

  afterAll(async () => {
    await unlockIndexer(first).catch(() => undefined);
    await first.end().catch(() => undefined);
    await second.end().catch(() => undefined);
  });

  beforeEach(async () => {
    await unlockIndexer(first).catch(() => undefined);
  });

  it('allows only one session to hold the lock and releases it when that connection closes', async () => {
    expect(await tryLockIndexer(first)).toBe(true);
    expect(await holdsIndexerLock(first)).toBe(true);
    expect(await tryLockIndexer(second)).toBe(false);

    // Dropping the lock connection releases the session lock so a standby can take over.
    await first.end();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await tryLockIndexer(second)).toBe(true);
    await unlockIndexer(second);
  });
});
