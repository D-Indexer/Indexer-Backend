import { Client, Pool, type PoolConfig } from 'pg';
import type { LruCache } from '../cache';
import { getEnv, type AppEnv } from '../config/env';
import { logger } from '../utils/logger';

export type PoolEnv = Pick<AppEnv, 'DB_MAX_CONNECTIONS' | 'DB_IDLE_TIMEOUT_MS' | 'DB_CONNECTION_TIMEOUT_MS'>;

/** Error text safe to log: connection strings may contain credentials. */
function redactError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/postgres(ql)?:\/\/\S+/gi, 'postgres://[redacted]');
}

export function createPool(connectionString: string, env: PoolEnv, extra: PoolConfig = {}): Pool {
  const created = new Pool({
    connectionString,
    max: env.DB_MAX_CONNECTIONS,
    idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
    ...extra,
  });
  // Without a listener, an idle backend being terminated (failover, restart)
  // is an unhandled 'error' event and crashes the process.
  created.on('error', (err) => logger.warn('Idle database client error', { error: redactError(err) }));
  return created;
}

let defaultPool: Pool | null = null;

function getDefaultPool(): Pool {
  if (!defaultPool) {
    const env = getEnv();
    defaultPool = createPool(env.DATABASE_URL, env);
  }
  return defaultPool;
}

/**
 * Process-wide pool for CLIs and module-level helpers; the API and the indexer
 * get theirs from `src/container.ts`. It is created on first use, so importing
 * this module needs no environment.
 */
const pool: Pool = new Proxy({} as Pool, {
  get(_target, property) {
    const target = getDefaultPool();
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === 'function' ? (value.bind(target) as unknown) : value;
  },
});

/**
 * Execute a query on `db` (defaulting to the shared pool) with the active
 * per-route `query_timeout` from AsyncLocalStorage context when set.
 * Safe under PgBouncer transaction pooling because `query_timeout` is enforced
 * per-query on the client without mutating session state.
 */
export async function queryWithRouteTimeout<R extends QueryResultRow = QueryResultRow>(
  textOrConfig: string | QueryConfig,
  values?: unknown[],
  db: Pick<Pool, 'query'> = pool,
): Promise<QueryResult<R>> {
  const timeoutMs = getDbTimeout();
  if (typeof textOrConfig === 'string') {
    if (timeoutMs !== undefined) {
      return db.query<R>({ text: textOrConfig, values, query_timeout: timeoutMs } as QueryConfig);
    }
    return db.query<R>(textOrConfig, values);
  }
  if (timeoutMs !== undefined && !('query_timeout' in textOrConfig)) {
    return db.query<R>({ ...textOrConfig, query_timeout: timeoutMs } as QueryConfig);
  }
  return db.query<R>(textOrConfig);
}

/**
 * Apply `SET LOCAL statement_timeout` inside an active transaction on `client`
 * using the per-route timeout budget from AsyncLocalStorage context (or an
 * explicit override). Because `SET LOCAL` is transaction-scoped, it is safe
 * with PgBouncer transaction pooling.
 */
export async function withRouteTimeout<T>(
  client: Pick<PoolClient, 'query'>,
  fn: () => Promise<T>,
  overrideTimeoutMs?: number,
): Promise<T> {
  const timeoutMs = overrideTimeoutMs ?? getDbTimeout();
  if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    const ms = Math.floor(timeoutMs);
    await client.query(`SET LOCAL statement_timeout = ${ms}`);
  }
  return fn();
}

export default pool;

/** End the process-wide pool, if it was ever used. The next query opens a new one. */
export async function closeDefaultPool(): Promise<void> {
  const current = defaultPool;
  defaultPool = null;
  await current?.end();
}

/** Retry `SELECT 1` with exponential backoff until the database answers or `timeoutMs` passes. */
export async function waitForDatabase(
  db: Pick<Pool, 'query'>,
  options: { timeoutMs: number; maxDelayMs: number }
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  for (let delay = 50; ; delay = Math.min(delay * 2, options.maxDelayMs)) {
    try {
      await db.query('SELECT 1');
      return;
    } catch (err) {
      if (Date.now() + delay >= deadline) {
        throw new Error(`Database not reachable within ${options.timeoutMs} ms: ${redactError(err)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

const CACHE_INVALIDATE_CHANNEL = 'cache_invalidate';

const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 30_000;

export interface CacheInvalidationOptions {
  /**
   * LISTEN is session state: this must be a direct connection, never a
   * transaction-mode PgBouncer (see docs/database-connections.md).
   */
  connectionString: string;
  cache: Pick<LruCache, 'invalidateTag' | 'flush'>;
}

export interface CacheInvalidationListener {
  start(): void;
  stop(): Promise<void>;
  /** Whether LISTEN is active. While it is not, staleness is bounded by the cache TTL. */
  isUp(): boolean;
}

/**
 * Applies `cache_invalidate` notifications to a cache over a dedicated,
 * auto-reconnecting connection.
 */
export function createCacheInvalidationListener(
  options: CacheInvalidationOptions
): CacheInvalidationListener {
  const { connectionString, cache } = options;
  let running = false;
  let up = false;
  let attempts = 0;
  let client: Client | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;

  function handleNotification(payload: string | undefined): void {
    const tags = (payload ?? '')
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag.length > 0);
    // An empty payload means "invalidate everything".
    if (tags.length === 0) cache.flush();
    for (const tag of tags) cache.invalidateTag(tag);
  }

  function discard(broken: Client): void {
    if (client !== broken) return;
    client = null;
    up = false;
    void closeQuietly(broken);
    if (!running) return;
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempts, RECONNECT_MAX_DELAY_MS);
    attempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
    // Do not keep the process alive solely for reconnects.
    reconnectTimer.unref();
  }

  async function connect(): Promise<void> {
    const current = new Client({ connectionString });
    client = current;
    current.on('notification', (msg) => {
      if (msg.channel === CACHE_INVALIDATE_CHANNEL) handleNotification(msg.payload);
    });
    current.on('error', () => discard(current));
    current.on('end', () => discard(current));
    try {
      await current.connect();
      await current.query(`LISTEN ${CACHE_INVALIDATE_CHANNEL}`);
      if (client !== current) return;
      up = true;
      attempts = 0;
      // Notifications sent while disconnected are lost, so nothing cached can be trusted.
      cache.flush();
    } catch {
      discard(current);
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      void connect();
    },
    async stop() {
      running = false;
      up = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const current = client;
      client = null;
      if (current) await closeQuietly(current);
    },
    isUp: () => up,
  };
}

async function closeQuietly(client: Client): Promise<void> {
  client.removeAllListeners();
  // The socket can still fail while closing.
  client.on('error', () => undefined);
  try {
    await client.end();
  } catch {
    /* already closed */
  }
}

/** Invalidate `tags` in every process that listens; an empty list invalidates everything. */
export async function publishCacheInvalidation(db: Pick<Pool, 'query'>, tags: string[]): Promise<void> {
  await db.query('SELECT pg_notify($1, $2)', [CACHE_INVALIDATE_CHANNEL, tags.join(',')]);
}
