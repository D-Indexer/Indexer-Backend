# Solution plan: issues #389 to #392

How each issue would be solved. This document only describes the approach; no source or config files are changed here.

## Things in the repo that affect the plan

- **No admin port exists.** No `ADMIN_*` setting is in `src/config/env.ts`, and there is no `src/admin/` directory. #392 needs a separate listener bound to an internal interface, which #391 can reuse for `/metrics`.
- **No metrics or tracing libraries.** `package.json` has no `prom-client`, no OpenTelemetry packages and no `undici`. #390 and #391 both start from adding dependencies, and #391 needs a `/metrics` route (see the shared step below).
- **No trace context in the data model.** There is no `traceparent` column anywhere; the outbox table lives in `database/schema.sql` and its consumer is `src/outbox/dispatcher.ts`.
- **`.github/` holds only `workflows/`.** There is no `SECURITY.md`, issue template or dependabot file.
- **A pattern for `/.well-known/` already exists:** `src/routes/stellarToml.routes.ts` serves `/.well-known/stellar.toml`, so `security.txt` follows the same shape.
- **No signal handlers except `SIGTERM` and `SIGINT`** (`src/server.ts`), so `SIGUSR2` is free for #392.

## Shared first step: metrics and admin listener

1. Add `prom-client` and `src/metrics/registry.ts` with the default registry.
2. Add a second `http.createServer` bound to `ADMIN_HOST` (default `127.0.0.1`) and `ADMIN_PORT`, started from `src/server.ts` and from the indexer entry point. It serves `/metrics` and, later, the profiling endpoints. It is never mounted on the public Express app.
3. Protect it with a bearer token (`ADMIN_TOKEN`) as a second layer even though it is internal.

## #389: security policy and `security.txt`

- **`SECURITY.md`:** at the repository root, with scope (the API, indexer and uploads), supported versions, how to report (GitHub private vulnerability reporting plus an email address), response targets (acknowledge in 3 working days, triage in 7, fix or mitigation plan in 30) and a safe-harbour paragraph.
- **Private reporting:** enable "Private vulnerability reporting" under repository Settings, then Security. This is a repository setting, not a file, so it needs a maintainer to switch it on; the plan records it as a manual step.
- **Endpoint:** `GET /.well-known/security.txt` in a new `src/routes/securityTxt.routes.ts`, modelled on `stellarToml.routes.ts`. It returns `text/plain; charset=utf-8` with `Contact` (a `mailto:` or advisory URL), `Expires` (an RFC 3339 timestamp), `Policy` (the `SECURITY.md` URL), `Preferred-Languages` and optionally `Canonical`. Contact, policy and languages come from new env vars (`SECURITY_CONTACT`, `SECURITY_POLICY_URL`); the route returns 404 when the contact is unset rather than publishing a placeholder.
- **Expiry:** compute `Expires` from config (`SECURITY_TXT_EXPIRES`, or by default one year from the build date) and refuse to start when it is already in the past.
- **CI check:** a script `scripts/check-security-txt.ts` that builds the file and fails when `Expires` is under 30 days away; run it from the workflow in `.github/workflows/` on a weekly schedule as well as on pull requests, so an approaching expiry is noticed even when nobody pushes.
- **Tests:** the route returns the required fields in order, the `Expires` format is valid, a missing contact gives 404, and the expiry check passes and fails on the right dates.

## #390: OpenTelemetry tracing

- **Dependencies:** `@opentelemetry/sdk-node`, `@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/instrumentation-http`, `-undici` and `-pg`, `@opentelemetry/api`.
- **Bootstrap:** `src/tracing.ts`, loaded first in `src/server.ts` and the indexer entry point. It starts the SDK only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set and otherwise leaves the API as a no-op, so there is no cost without a collector. Set `service.name` per process (`api`, `indexer`).
- **Spans:** `indexer.tick` around each tick in `src/indexer/stellar.ts`, with child spans `rpc.getEvents` (in `rpc.ts`), `page.apply` (the page transaction) and `outbox.dispatch` (in `dispatcher.ts`). Add attributes: ledger range, event count, and the outbox row id.
- **Cross-process link:** add a nullable `traceparent text` column to the outbox table (a migration under `database/`), write `traceparent` from the active context when `enqueueOutbox` inserts a row, and have the dispatcher extract it and start `outbox.dispatch` with a span link (not a parent) to the originating `page.apply` span, because dispatch may happen much later.
- **Privacy:** do not put payloads, webhook URLs with secrets or addresses into span attributes.
- **Tests:** an in-memory span exporter confirms span names, the parent/child structure and that the dispatch span links to the stored `traceparent`; the SDK is not started without an endpoint.

## #391: exemplars on latency metrics

- **Prerequisite:** the shared metrics step, plus #390, so a trace id exists.
- **Exemplars:** `prom-client` supports exemplars only in OpenMetrics mode. Switch the registry to `Registry.OPENMETRICS_CONTENT_TYPE` for the histograms that need it, and record `observeWithExemplar({ labels, value, exemplarLabels: { trace_id } })` for `http_request_duration_seconds` (in a request middleware) and `db_query_duration_seconds` (around the `pg` pool query wrapper in `src/db/client.ts`). Use the trace id from `trace.getActiveSpan()`; skip the exemplar when there is none.
- **Content negotiation:** `/metrics` returns OpenMetrics when the `Accept` header asks for `application/openmetrics-text`, and the classic text format otherwise, since exemplars are invalid in the classic format.
- **Docs:** `docs/observability/exemplars.md` describing the Grafana Prometheus data source setting "Exemplars" (internal link to the Tempo or Jaeger data source, label `trace_id`) and how to enable exemplar storage in Prometheus (`--enable-feature=exemplar-storage`).
- **Tests:** the OpenMetrics response contains `# {trace_id="..."}` on bucket lines when a span is active, and the classic format has no exemplars.

## #392: on-demand profiling (new `src/admin/profiling.ts`)

- **Where:** routes on the admin listener from the shared step, never on the public app: `POST /admin/profile/cpu?seconds=30` and `POST /admin/profile/heap`. A `SIGUSR2` handler triggers the same CPU capture for hosts without admin network access.
- **CPU profile:** `node:inspector` `Session`: `Profiler.enable`, `Profiler.start`, wait up to the capped duration (default 30 s, maximum 120 s), `Profiler.stop`, then write the `.cpuprofile` JSON.
- **Heap snapshot:** `v8.writeHeapSnapshot(path)`. Warn in the docs that this pauses the process and needs memory roughly the size of the heap, so it should run on one replica.
- **Limits:** one capture at a time (409 while busy), a minimum interval between captures (`PROFILE_MIN_INTERVAL_MS`), a size cap checked after the write (delete and report when exceeded) and a directory quota that removes the oldest files.
- **Storage:** `PROFILE_DIR` (default a temp directory). An object-store upload is a follow-up behind an interface so the plan does not pull in a cloud SDK.
- **Optional Pyroscope:** `@pyroscope/nodejs`, started only when `PYROSCOPE_SERVER_ADDRESS` is set, in `src/admin/profiling.ts`.
- **Tests:** a short CPU capture creates a valid JSON file with a `nodes` array, concurrent captures are rejected, the interval limit applies and the endpoint is absent on the public port.

## Order

1. Shared step (admin listener, `prom-client`, `/metrics`).
2. #389 (independent and quick).
3. #392 (uses the admin listener only).
4. #390 (new dependencies, a migration).
5. #391 (depends on #390 and the metrics step).
