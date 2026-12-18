import { Router } from 'express';
import pool from '../db/client';
import { getEnv } from '../config/env';
import { readState, STATE } from '../indexer/stellar';
import { getCacheStats } from '../cache';
import type { ComponentHealth, Lifecycle } from '../lifecycle';

export interface HealthRoutesDeps {
  db: Pool;
  env: Pick<Env, 'HEALTHCHECK_DATABASE_TIMEOUT_MS' | 'INDEXER_STALE_AFTER_MS'>;
  readState: (db: Pool) => Promise<Partial<Record<string, string>>>;
  lifecycle?: Pick<Lifecycle, 'health'>;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Healthcheck timed out')), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function parseJson(value: string | undefined): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

type DependencyStatus = 'ok' | 'unreachable' | 'skipped';

interface DependencyCheck {
  status: DependencyStatus;
  latencyMs: number | null;
}

interface ReadinessChecks {
  db: DependencyCheck;
  ipfs: DependencyCheck;
}

let cachedChecks: { at: number; checks: ReadinessChecks } | null = null;

async function timed(check: () => Promise<unknown>): Promise<DependencyCheck> {
  const startedAt = performance.now();
  try {
    await check();
    return { status: 'ok', latencyMs: Math.round(performance.now() - startedAt) };
  } catch {
    return { status: 'unreachable', latencyMs: Math.round(performance.now() - startedAt) };
  }
}

/**
 * Run the readiness dependency checks, reusing a result for
 * HEALTHCHECK_CACHE_MS so frequent probes cannot storm the dependencies.
 */
async function runReadinessChecks(): Promise<ReadinessChecks> {
  const now = Date.now();
  if (cachedChecks && now - cachedChecks.at < env.HEALTHCHECK_CACHE_MS) {
    return cachedChecks.checks;
  }

  const [db, ipfs] = await Promise.all([
    timed(() => withTimeout(readState(pool), env.HEALTHCHECK_DATABASE_TIMEOUT_MS)),
    timed(() => checkKuboReachable(env.HEALTHCHECK_IPFS_TIMEOUT_MS)),
  ]);

  const checks: ReadinessChecks = { db, ipfs };
  cachedChecks = { at: Date.now(), checks };
  return checks;
}

/**
 * Liveness: the process is up and the event loop answers. No I/O, so a
 * database or Kubo blip never makes an orchestrator restart a healthy pod.
 */
router.get('/live', (req, res) => {
  res.status(200).json({ status: 'ok', requestId: req.id });
});

/**
 * Readiness: 200 only when the API can serve traffic — not shutting down, the
 * database answers within HEALTHCHECK_DATABASE_TIMEOUT_MS and the Kubo node
 * answers `/api/v0/version` within HEALTHCHECK_IPFS_TIMEOUT_MS.
 */
router.get(
  '/ready',
  asyncHandler(async (req, res) => {
    if (isShuttingDown()) {
      res.setHeader('Connection', 'close');
      res.status(503).json({
        status: 'shutting_down',
        dependencies: {
          db: { status: 'skipped', latencyMs: null },
          ipfs: { status: 'skipped', latencyMs: null },
        },
        requestId: req.id,
      });
      return;
    }

    const dependencies = await runReadinessChecks();
    const ready = dependencies.db.status === 'ok' && dependencies.ipfs.status === 'ok';

    res.status(ready ? 200 : 503).json({
      status: ready ? 'ok' : 'degraded',
      dependencies,
      requestId: req.id,
    });
  })
);

/**
 * API health: 200 when the database answers. Indexer state is reported for
 * visibility but doesn't affect the status code; the indexer process has its
 * own healthcheck (`npm run indexer -- healthcheck`).
 */
router.get('/', async (req, res) => {
  let dbOk = false;
  let state: Partial<Record<string, string>> = {};
  try {
    state = await withTimeout(readState(pool), env.HEALTHCHECK_DATABASE_TIMEOUT_MS);
    dbOk = true;
  } catch {
    dbOk = false;
  }

  const lastSuccessAt = state[STATE.lastSuccessAt] ?? null;
  const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : NaN;
  const stale = !Number.isFinite(lastSuccessMs) || Date.now() - lastSuccessMs > env.INDEXER_STALE_AFTER_MS;

  const lastLedger = state[STATE.lastLedger];

  let components: Record<string, ComponentHealth> = {};
  if (lifecycle) {
    try {
      components = lifecycle.health();
    } catch {
      components = {};
    }
  }
  const componentFailed = Object.values(components).some((component) => component.status === 'failed');
  const healthy = dbOk && !componentFailed;

  res.status(healthy ? 200 : 503).json({
    status: healthy ? 'ok' : 'degraded',
    db: dbOk ? 'ok' : 'unreachable',
    indexer: {
      status: state[STATE.status] ?? 'not_started',
      stale,
      lastLedger: lastLedger !== undefined ? Number(lastLedger) : null,
      lastSuccessAt,
      lastError: state[STATE.lastError] ?? null,
    },
    components,
    requestId: req.id,
  });
});

export default router;
