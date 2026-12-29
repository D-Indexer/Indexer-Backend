# Database connections and PgBouncer

Managed Postgres is usually fronted by PgBouncer in **transaction mode**: a
client gets a server connection only for the length of one transaction, then
it goes back to the pool for other clients to use. Anything that keeps state
on the session (the server connection) breaks in that mode. It can vanish
between statements, or worse, leak to an unrelated client.

This document lists every database connection in the codebase and says which
URL it must use.

## The two URLs

| Variable              | Points at                                | Used for                                          |
| --------------------- | ---------------------------------------- | ------------------------------------------------- |
| `DATABASE_URL`        | the pooler (PgBouncer, transaction mode) | everything that is transaction-safe (the default) |
| `DATABASE_DIRECT_URL` | Postgres directly, bypassing the pooler  | session-required connections (see below)          |

`DATABASE_DIRECT_URL` is optional. When it is unset, `getDirectDatabaseUrl()`
in `src/config/env.ts` falls back to `DATABASE_URL`, so deployments without a
pooler need no change.

Keep the number of direct connections small and fixed: one per LISTEN
channel per process, one for the indexer lock, and short-lived ones for
migrations.

## What breaks in transaction mode

| Pattern                                                   | Why it breaks                                                            | Use instead                                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `LISTEN`                                                  | the subscription lives on a server connection the client no longer holds | a dedicated `pg.Client` on `DATABASE_DIRECT_URL`                                                  |
| `pg_advisory_lock` / `pg_try_advisory_lock`               | the lock is held by a shared server connection                           | `pg_advisory_xact_lock` inside a transaction, or a direct connection                              |
| `SET ...` / `set_config(..., false)`                      | the setting leaks to whichever client gets that server connection next   | `SET LOCAL ...` / `set_config(..., true)` inside `BEGIN ... COMMIT`                               |
| Named prepared statements (`{ name: '...' }` in `pg`)     | the statement exists only on one server connection                       | unnamed statements (the `pg` default). PgBouncer ≥ 1.21 with `max_prepared_statements` also works |
| Temp tables or `WITH HOLD` cursors that span transactions | session-scoped                                                           | keep them inside one transaction                                                                  |

These are transaction-safe: single queries, `BEGIN ... COMMIT` on one
checked-out `PoolClient`, `SELECT ... FOR UPDATE [SKIP LOCKED]`,
`pg_notify(...)` (delivered on commit), and parameterised queries (`pg` uses
the unnamed prepared statement).

## Audit

### Session-required: must use `DATABASE_DIRECT_URL`

| Where                                                                      | What                                                                                                |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/db/client.ts`: `createCacheInvalidationListener`                      | `LISTEN cache_invalidate` for cache invalidation                                                    |
| `src/db/listen.ts`: `subscribeIndexed`                                     | `LISTEN folder_indexed`. Defaults to `DATABASE_DIRECT_URL`; callers can override `connectionString` |
| `src/featureFlags.ts`: `listener` option                                   | `LISTEN` for flag invalidation. Callers must pass a dedicated direct `Client`                       |
| `src/indexer/main.ts`: indexer lock (`tryLockIndexer`)                     | process-lifetime session lock. Runs on a dedicated direct `Client`                                  |
| `src/indexer/main.ts`: `migrate()` at startup                              | schema DDL. Runs on a short-lived direct pool                                                       |
| `src/db/migrate.ts` (`npm run db:migrate`)                                 | schema DDL. Runs on a direct pool                                                                   |
| `src/__tests__/testUtils.ts`: `setupWorkerSchema` / `teardownWorkerSchema` | test DDL. Uses `TEST_DATABASE_DIRECT_URL` / `DATABASE_DIRECT_URL` when set                          |

### Transaction-safe: pooled `DATABASE_URL`

| Where                                                              | Notes                                                            |
| ------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `src/container.ts` main pool (API, services)                       | single queries                                                   |
| `src/indexer/stellar.ts`: `processPageInContext`, `recordGap`      | `BEGIN ... COMMIT` on one client, `FOR UPDATE`                   |
| `src/jobs/runner.ts`: `claimOne` and status updates                | `FOR UPDATE SKIP LOCKED` inside one transaction, leases are rows |
| `src/middleware/idempotency.ts`                                    | single queries                                                   |
| `src/db/client.ts`: `publishCacheInvalidation`                     | `pg_notify` is transaction-safe                                  |
| `src/featureFlags.ts`: flag writes and `pg_notify`                 | single queries                                                   |
| `src/cli/*` (`abuse`, `flags`, `moderation`, `webhooks`, `doctor`) | single queries                                                   |

### Known caveat: the test harness

`createWorkerPool()` in `src/__tests__/testUtils.ts` picks the per-worker schema
with a session-level `SET search_path` on each new connection. That doesn't
stick through PgBouncer in transaction mode. The `pgbouncer` CI job works
around it by setting the schema as a role default
(`ALTER ROLE folder IN DATABASE folder_test SET search_path = test_1, public`),
which PgBouncer's server connections pick up at login. This is possible
because `npm test` runs `--runInBand`, so there is only one worker.

## Per-role runtime limits

`database/roles.sql` sets these limits. Override one with the custom setting when applying it:
`PGOPTIONS="-c app.api_statement_timeout=5s" psql "$DATABASE_URL" -f database/roles.sql`.

| Role             | `statement_timeout`                   | `idle_in_transaction_session_timeout` | `lock_timeout`                   |
| ---------------- | ------------------------------------- | ------------------------------------- | -------------------------------- |
| `folder_api`     | 2s (`app.api_statement_timeout`)      | 5s (`app.api_idle_tx_timeout`)        | 1s (`app.api_lock_timeout`)      |
| `folder_indexer` | 60s (`app.indexer_statement_timeout`) | 60s (`app.indexer_idle_tx_timeout`)   | 10s (`app.indexer_lock_timeout`) |
| `folder_owner`   | unbounded                             | unbounded                             | unbounded                        |

They apply to sessions that log in as the role itself, not to members of it. The API answers a
timed-out query (SQLSTATE `57014`, `55P03`) with `503` and `Retry-After`; the indexer retries it.

## Rules for new code

1. Default to the pooled `DATABASE_URL` (the container's pool).
2. Don't use session `SET`. Use `SET LOCAL` (or `set_config(name, value, true)`)
   inside an explicit transaction on one `PoolClient`.
3. Need a lock? Prefer `pg_advisory_xact_lock` inside a transaction, or a row
   lock. If the lock has to outlive a transaction, open a dedicated `pg.Client`
   on `getDirectDatabaseUrl(env)` and add it to the audit above.
4. Need `LISTEN`? Use a dedicated `pg.Client` on `getDirectDatabaseUrl(env)`
   with reconnect handling (see `src/db/listen.ts`), and add it to the audit.
5. Don't pass `name:` to `pg` queries (named prepared statements).

## Testing through PgBouncer

- **CI:** the `pgbouncer` job in `.github/workflows/ci.yml` runs `npm test` with
  `TEST_DATABASE_URL` pointing at PgBouncer (transaction mode, pool size 3) and
  `TEST_DATABASE_DIRECT_URL` pointing at Postgres.
- **Locally:** `docker compose --profile pgbouncer up -d postgres pgbouncer`, then

  ```sh
  TEST_DATABASE_URL=postgresql://folder:folder@localhost:6432/folder \
  TEST_DATABASE_DIRECT_URL=postgresql://folder:folder@localhost:5432/folder \
  npm test
  ```

  Set the role-default `search_path` first, as described in the test-harness
  caveat above.

## High availability: PgBouncer + Postgres failover

`deploy/ha/` contains a reference deployment for a highly available data layer:
two Postgres nodes managed by Patroni (a primary and a synchronous standby), a
PgBouncer in front of them in transaction mode, and a small service that holds
the direct connections (indexer lock, `LISTEN` channels). On Kubernetes the
equivalent is the CloudNativePG operator with a `Pooler` resource; the
connection rules below are identical.

```sh
docker compose -f deploy/ha/docker-compose.yml --profile ha up -d
```

The compose profile exposes:

| Endpoint | Port | Use |
| -------- | ---- | --- |
| PgBouncer (transaction mode) | 6432 | `DATABASE_URL` |
| Patroni REST API (primary)    | 8008 | health checks, `POST /switchover`, `POST /failover` |
| Postgres (primary)            | 5432 | `DATABASE_DIRECT_URL` |

`DATABASE_DIRECT_URL` must point at the **primary's** address, not at a fixed
node. In the reference deployment it is a DNS name (or a Kubernetes Service)
that Patroni's `callback`/`pgbouncer` reload keeps pointed at the current
primary, so a promoted standby is picked up without a restart.

### What happens on promotion

Failover is not transparent for session-scoped state. Each connection type
breaks differently and recovers differently:

| Connection | What happens when the primary is demoted | Recovery |
| ---------- | ---------------------------------------- | -------- |
| Indexer advisory lock (`src/indexer/main.ts`) | the session ends, so the lock is released by the server; the indexer's `pg.Client` errors | the indexer detects the connection error, reconnects to the new primary and re-acquires the lock with `pg_try_advisory_lock` before processing the next page. No second indexer can hold it in the meantime because the old session is gone |
| `LISTEN` channels (`src/db/listen.ts`, `connectListener`, feature-flag listener) | the subscription dies with the server connection; notifications emitted during the gap are **not** replayed | each listener reconnects with backoff and re-issues `LISTEN`. Because `NOTIFY` is fire-and-forget, consumers must treat a missed notification as a cache miss, not as data loss: the cache is re-read from the table on the next access |
| In-flight page transactions (`processPageInContext`, `recordGap`) | the transaction is aborted and the client sees a connection error | the page is retried on a fresh pooled connection. Page writes are idempotent (upsert on the page's natural key inside one transaction), so a retry after an ambiguous commit cannot duplicate events |
| Job leases (`src/jobs/runner.ts`) | the lease row is still committed; the worker that lost its connection stops heartbeating | the lease expires and another worker claims the job with `FOR UPDATE SKIP LOCKED` |
| API pool (`src/container.ts`) | pooled connections are dropped; PgBouncer returns errors until its server pool is re-established | `pg` pool errors are logged and the pool reconnects; requests during the gap return 503 and succeed once the pool is warm |

### Expected recovery time

The failover test asserts **recovery in under 60 seconds**, measured from the
promotion to the point where all of the following hold:

1. the indexer holds the advisory lock again and has advanced past the page it
   was processing when the primary went away;
2. every `LISTEN` connection is subscribed again on the new primary;
3. the API answers a health/read request with 200.

The budget breaks down roughly as: Patroni detects the failure and promotes the
standby (a few seconds with synchronous replication and `ttl`/`loop_wait` tuned
for the test), PgBouncer's server pool reconnects, then the indexer's and
listeners' reconnect backoff (capped at a few seconds) elapses. The dominant
term is Patroni's promotion; the application-side reconnects are designed to
finish within a single backoff interval.

### Running the failover test

The scripted failover test runs nightly (see `.github/workflows/`). Locally:

```sh
docker compose -f deploy/ha/docker-compose.yml --profile ha up -d
npm run test:failover
```

The test starts indexing, promotes the standby mid-page via the Patroni REST
API (`POST /failover`), and then asserts the four conditions above plus that
the indexed event count is exactly the number of events written — no losses and
no duplicates.
