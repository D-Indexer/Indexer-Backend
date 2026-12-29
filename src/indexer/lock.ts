import type { Client } from 'pg';

/**
 * Advisory lock key used to elect a single active indexer writer.
 *
 * Session-level advisory locks are bound to the connection that acquired them:
 * if that connection drops, PostgreSQL releases the lock automatically and a
 * standby replica can take over. See docs/database-connections.md.
 */
export const INDEXER_LOCK_KEY = 4815162342;

export type LockQueryable = Pick<Client, 'query'>;

/** Try to acquire the single-writer indexer lock without blocking. */
export async function tryLockIndexer(client: LockQueryable): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>(
    'SELECT pg_try_advisory_lock($1)::boolean AS locked',
    [INDEXER_LOCK_KEY]
  );
  return rows[0]?.locked === true;
}

/** Release the indexer lock. Safe to call when the lock is not held. */
export async function unlockIndexer(client: LockQueryable): Promise<void> {
  await client.query('SELECT pg_advisory_unlock($1)', [INDEXER_LOCK_KEY]);
}

/**
 * Reports whether this session still holds the indexer lock. Used by the
 * entrypoint to detect a silently dropped connection before doing work.
 */
export async function holdsIndexerLock(client: LockQueryable): Promise<boolean> {
  const { rows } = await client.query<{ held: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory'
          AND pid = pg_backend_pid()
          AND granted = true
          AND (classid::bigint << 32 | objid::bigint) = $1
     ) AS held`,
    [INDEXER_LOCK_KEY]
  );
  return rows[0]?.held === true;
}
