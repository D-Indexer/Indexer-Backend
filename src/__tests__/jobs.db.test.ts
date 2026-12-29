/** Postgres-backed tests for the shared job runner: leasing, retries, schedules. */
import { Pool } from 'pg';
import {
  registerJob,
  clearJobs,
  startRunner,
  stopRunner,
  getJobStatus,
  ensureSchema,
  previousCronTick,
  isValidCron,
} from '../jobs/runner';
import { describeDb, waitFor } from './testUtils';

const connectionString = process.env['TEST_DATABASE_URL'] ?? '';

// Applying the schema takes longer than Jest's default 5 s on a loaded machine.
jest.setTimeout(60_000);

describeDb('job runner (postgres)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString });
    await ensureSchema(pool);
  });

  afterAll(async () => {
    await stopRunner();
    await pool.query('DELETE FROM job_runs');
    await pool.query('DELETE FROM jobs');
    await pool.end();
  });

  beforeEach(async () => {
    await stopRunner();
    clearJobs();
    await pool.query('DELETE FROM job_runs');
    await pool.query('DELETE FROM jobs');
  });

  it('runs a queued job exactly once', async () => {
    let calls = 0;
    registerJob({
      name: 'test-once',
      handler: async () => {
        calls++;
      },
    });
    await startRunner({ pool, pollIntervalMs: 50 });

    await pool.query(
      `INSERT INTO job_runs (job_name, status, run_at) VALUES ('test-once', 'pending', now())`
    );

    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT status FROM job_runs WHERE job_name = 'test-once'`);
      return rows.length === 1 && rows[0]?.status === 'succeeded';
    });

    expect(calls).toBe(1);
  });

  it('leases a run so two workers do not execute it twice', async () => {
    let calls = 0;
    registerJob({
      name: 'test-lease',
      handler: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 200));
      },
    });

    // Two independent runners sharing the same pool (simulating replicas).
    await startRunner({ pool, pollIntervalMs: 50, workerId: 'w1' });
    // Second runner uses a separate pool to simulate a distinct replica.
    const pool2 = new Pool({ connectionString });
    await ensureSchema(pool2);

    await pool.query(
      `INSERT INTO job_runs (job_name, status, run_at) VALUES ('test-lease', 'pending', now())`
    );

    // Start a second runner on pool2 by temporarily swapping module state is
    // not supported; instead we validate leasing at the SQL level by claiming
    // concurrently.
    const claim = async (p: Pool, wid: string) => {
      const client = await p.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query(
          `SELECT r.id FROM job_runs r
             JOIN jobs j ON j.name = r.job_name
            WHERE r.status IN ('pending','retrying') AND r.run_at <= now()
            ORDER BY r.run_at ASC
            FOR UPDATE OF r SKIP LOCKED LIMIT 1`
        );
        if (rows.length === 0) {
          await client.query('COMMIT');
          return null;
        }
        await client.query(
          `UPDATE job_runs SET status='running', locked_by=$2, lease_expires_at=now() + interval '60 seconds' WHERE id=$1`,
          [rows[0]?.id, wid]
        );
        await client.query('COMMIT');
        return rows[0]?.id as string;
      } finally {
        client.release();
      }
    };

    // Wait for the runner to pick up the run.
    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT status FROM job_runs WHERE job_name = 'test-lease'`);
      return rows.length === 1 && rows[0]?.status === 'running';
    });

    // A concurrent claim from another replica must find nothing.
    const other = await claim(pool2, 'w2');
    expect(other).toBeNull();

    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT status FROM job_runs WHERE job_name = 'test-lease'`);
      return rows.length === 1 && rows[0]?.status === 'succeeded';
    });
    expect(calls).toBe(1);

    await pool2.end();
  });

  it('retries with backoff and lands in failed after max attempts', async () => {
    let attempts = 0;
    registerJob({
      name: 'test-retry',
      maxAttempts: 3,
      backoffBaseMs: 20,
      backoffMaxMs: 50,
      handler: async () => {
        attempts++;
        throw new Error('boom');
      },
    });
    await startRunner({ pool, pollIntervalMs: 30 });

    await pool.query(
      `INSERT INTO job_runs (job_name, status, run_at) VALUES ('test-retry', 'pending', now())`
    );

    await waitFor(async () => {
      const { rows } = await pool.query(
        `SELECT status, attempt, last_error FROM job_runs WHERE job_name = 'test-retry'`
      );
      return rows.length === 1 && rows[0]?.status === 'failed';
    });

    const { rows } = await pool.query(
      `SELECT status, attempt, last_error FROM job_runs WHERE job_name = 'test-retry'`
    );
    expect(rows[0]?.status).toBe('failed');
    expect(rows[0]?.attempt).toBe(3);
    expect(rows[0]?.last_error).toContain('boom');
    expect(attempts).toBe(3);
  });

  it('enqueues a cron job exactly once per tick across replicas', async () => {
    registerJob({
      name: 'test-cron',
      cron: '* * * * *',
      handler: async () => {},
    });
    await startRunner({ pool, pollIntervalMs: 50 });

    // Wait for at least one scheduled run to be enqueued.
    await waitFor(async () => {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS c FROM job_runs WHERE job_name = 'test-cron' AND scheduled_for IS NOT NULL`
      );
      return rows[0]?.c >= 1;
    });

    // Simulate a second replica enqueuing the same tick: unique constraint
    // must prevent a duplicate.
    const tick = previousCronTick('* * * * *', new Date());
    expect(tick).not.toBeNull();
    await pool.query(
      `INSERT INTO job_runs (job_name, scheduled_for, status, run_at)
       VALUES ('test-cron', $1, 'pending', $1)
       ON CONFLICT (job_name, scheduled_for) WHERE scheduled_for IS NOT NULL DO NOTHING`,
      [tick]
    );

    const { rows } = await pool.query(
      `SELECT count(*)::int AS c FROM job_runs
        WHERE job_name = 'test-cron' AND scheduled_for = $1`,
      [tick]
    );
    expect(rows[0]?.c).toBe(1);
  });

  it('reports job status', async () => {
    registerJob({ name: 'test-status', handler: async () => {} });
    await startRunner({ pool, pollIntervalMs: 50 });
    await pool.query(
      `INSERT INTO job_runs (job_name, status, run_at) VALUES ('test-status', 'pending', now())`
    );
    await waitFor(async () => {
      const statuses = await getJobStatus(pool, 'test-status');
      return statuses.length === 1 && statuses[0]?.succeeded === 1;
    });
    const statuses = await getJobStatus(pool, 'test-status');
    expect(statuses[0]?.name).toBe('test-status');
    expect(statuses[0]?.succeeded).toBe(1);
  });
});

describe('cron expressions', () => {
  it('validates cron expressions', () => {
    expect(isValidCron('* * * * *')).toBe(true);
    expect(isValidCron('*/5 0 * * *')).toBe(true);
    expect(isValidCron('0 12 1-5 * 1-5')).toBe(true);
    expect(isValidCron('bad')).toBe(false);
    expect(isValidCron('60 * * * *')).toBe(false);
  });
});
