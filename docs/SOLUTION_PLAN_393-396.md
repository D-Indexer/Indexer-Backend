# Solution plan: issues #393 to #396

How each issue would be solved. This document only describes the approach; no source files are changed here.

## Things in the repo that affect the plan

- **No metrics library or `/metrics` endpoint exists.** `package.json` has no `prom-client`, and no route exposes metrics. #393, #395 and #396 all export metrics, so they share one prerequisite: add `prom-client`, a registry module (for example `src/metrics/registry.ts`) and a `GET /metrics` route. Do this once, first. Protect the route the way other operator routes are protected, and keep it off the public CDN path.
- **The logger is a small hand-written one** (`src/utils/logger.ts`, 54 lines): `write(level, message, context)` formats a single line. There is no pino or winston, so #394 extends this function.
- **Event-loop lag is already measured** in `src/middleware/overload.ts` with `monitorEventLoopDelay`, which #393 can build on.
- **Feature flags are boolean only** (`feature_flags` table with `enabled`). #394 wants numeric rates (a sample percentage), so the flags need a numeric value or the rates need a separate settings table.
- **No `application_name` is set** anywhere in `src`, so every connection looks the same in `pg_stat_activity`.
- **`doctor` is one command**, not a command group (`src/cli/doctor.ts`). #396's `doctor locks` means adding a subcommand or a sibling script.

## Shared first step: metrics foundation

1. Add `prom-client` and `src/metrics/registry.ts` exporting a registry, `collectDefaultMetrics`, and helpers for histograms and counters.
2. Add `GET /metrics` in a new router, guarded by an env-configured token or bound to an internal port.
3. Test: the endpoint returns Prometheus text and includes default process metrics.

## #393: event-loop, GC and threadpool metrics (new `src/metrics/runtime.ts`)

- **Event-loop utilisation:** a gauge `nodejs_eventloop_utilization` set from `performance.eventLoopUtilization()` on a short interval, using the delta between samples (the raw value is cumulative).
- **GC pauses:** a `PerformanceObserver` on `gc` entries feeding a histogram `nodejs_gc_duration_seconds{kind}`, with `kind` mapped from `entry.detail.kind` (minor, major, incremental, weak callbacks).
- **Handles and requests:** gauges for active handles and active requests (`process.getActiveResourcesInfo()`).
- **Threadpool proxy:** every few seconds, time a no-op `fs.stat` and record the scheduling delay in a histogram `nodejs_threadpool_schedule_seconds`. A rising value means the libuv pool (default 4 threads, shared by `sharp`, DNS and `fs`) is saturated.
- **Documentation:** a section in `docs/` explaining `UV_THREADPOOL_SIZE`, how to read the proxy and a suggested starting value; also set it in `deploy/docker-compose.yml`.
- **Dashboards:** panels in the existing dashboard definitions, if any are committed (check `deploy/` and `docs/`), otherwise JSON examples in `docs/dashboards/`.
- **Tests:** unit tests with fake timers for the utilisation delta; the observer mapped through a stub.

## #394: log sampling and rate limiting (`src/utils/logger.ts`, request logging in `src/app.ts`)

- **Token bucket per message key:** the key is the message string plus an optional `context.key`. After `LOG_RATE_LIMIT_MAX` identical keys inside `LOG_RATE_LIMIT_INTERVAL_MS`, further lines are dropped and counted. When the window rolls over, emit one summary line, for example `suppressed: 4,312 "RPC getEvents failed"`.
- **Bounded memory:** cap the table (for example 1,000 keys) and evict the oldest, as `src/cache/index.ts` does for its entries.
- **Request-log sampling:** the `Request` info line in `src/app.ts` is written only for a configured fraction (default 10%) of successful requests. Always log status 4xx/5xx, requests slower than a threshold, and requests carrying a debug header such as `x-debug-log`.
- **Never drop errors:** `error`-level lines bypass the bucket, or use a much higher limit with a summary.
- **Runtime configuration:** add the settings (`log_sample_rate`, `log_rate_limit_max`) as numeric feature-flag values. This needs a small change to `featureFlags.ts` (a `value` column) or a separate table; the flag cache and `LISTEN` invalidation already exist and can be reused.
- **Tests:** a fake clock and a spy on the console writer: the 1st to Nth lines pass, the rest are suppressed, one summary appears after the window, and errors are never lost.

## #395: RPC latency and tick breakdown (`src/indexer/rpc.ts`, `src/indexer/stellar.ts`, `src/routes/health.routes.ts`)

- **RPC metrics:** wrap the request in `createRpcClient` (`rpc.ts`, around the `fetch` that already handles retries on 429 and 5xx) to observe `rpc_request_duration_seconds{method,endpoint,outcome}`. `outcome` is one of `ok`, `http_429`, `http_5xx`, `timeout` and `network_error`. Keep `endpoint` to the URL host only, so credentials in the path never reach a label. Add counters `rpc_throttled_total`, `rpc_server_errors_total` and `rpc_timeouts_total`.
- **Tick breakdown:** time the four phases of each tick in `stellar.ts` (fetch, decode, apply, commit) and observe `indexer_tick_phase_seconds{phase}`.
- **Health JSON:** keep a ring buffer of the last 100 ticks with the four durations and expose `tickBreakdown` (averages, p95 and the fetch share) in the indexer health response (`src/indexer/httpHealth.ts`).
- **Alert examples:** `docs/alerts/rpc.rules.yml` with two rules: provider error rate over 5% for 10 minutes (`rate(rpc_request_duration_seconds_count{outcome!="ok"}[10m]) / rate(...) > 0.05`) and fetch share over 80% of tick time.
- **Tests:** a stubbed `fetch` for each outcome; the ring buffer drops its oldest entry beyond 100.

## #396: Postgres wait events and locks (`src/db/client.ts`, new `src/db/sampler.ts`, `src/cli/doctor.ts`)

- **`application_name`:** set it on every pool and client: `api`, `indexer`, `ttl-job` (`src/indexer/ttl.ts`) and `cli:<command>`. Pass it through `Pool` options and the direct `Client` in `client.ts`. Check that it survives PgBouncer transaction pooling (a recent change here added it), because pooled connections may not carry the name; document the limit.
- **Sampler:** a dedicated `pg.Client` that every 5 seconds runs `SELECT application_name, wait_event_type, wait_event, count(*) FROM pg_stat_activity WHERE state != 'idle' GROUP BY 1,2,3`, then exports a gauge `pg_wait_events{application_name,wait_event_type,wait_event}`. Reset labels each sample so stale combinations disappear. Roles need `pg_read_all_stats` to see other roles' waits.
- **`doctor locks`:** add a subcommand that prints blocking chains from `pg_blocking_pids(pid)` joined to `pg_stat_activity` (blocked pid, blocker pid, application, wait time, query text truncated). Support `--json`, like `doctor`.
- **Safety:** the sampler uses its own connection and a statement timeout of a few hundred milliseconds so it can never add load under contention; it stops and logs when the connection drops.
- **Tests:** sampler against the Postgres test database (as `indexer.db.test.ts` does): create a lock in one connection and assert that `doctor locks` reports the chain.

## Order

1. Metrics foundation (shared).
2. #393 (self-contained).
3. #395 (touches the indexer loop).
4. #396 (needs the database and the pooling check).
5. #394 (needs the flag-model decision).
