# Solution plan: issues #397 to #400

How each issue would be solved. This document only describes the approach; no source, test or build files are changed here.

## Things in the repo that affect the plan

- **Test runner:** Jest (`jest --runInBand`), not Vitest. New tests go in `src/__tests__/*.test.ts`.
- **`fast-check`:** `src/__tests__/decode.fuzz.test.ts` imports it, but it is not listed in `package.json` here. Add it as a dev dependency before relying on it (needed by #399 and #400).
- **`scripts/build.mjs` does not exist.** `package.json` runs `tsc --noEmit && node scripts/build.mjs` and `deploy/Dockerfile` runs `npm run build`, but the file is neither in `scripts/` nor in the git history. #397 starts by creating it, and it is worth confirming how builds work today.
- **No metrics library:** there is no `prom-client` in `package.json`, so #397 and #398 either add one or hand-write the Prometheus text format.

## #400: differential tests between the decoders (new `src/__tests__/decode.diff.test.ts`)

- **Inputs:** `decode.ts` exports `decodeEvent` and `decodeTopic`; `generated/events.ts` exports `GENERATED_EVENT_DECODERS`, `getGeneratedEventDecoder` and `decodeGeneratedEvent`. For each event name in `GENERATED_EVENT_DECODERS`, build a valid topic and value from the decoder's own description of its fields.
- **Arbitraries:** reuse `arbitraryScVal` from `decode.fuzz.test.ts` by moving it to a shared helper (for example `src/__tests__/xdrArbitraries.ts`), and add per-event generators that produce well-formed payloads (addresses, `i128`, strings, bytes).
- **Property:** `fc.assert(fc.property(arbitraryEvent, (e) => expect(normalise(decodeEvent(e))).toEqual(normalise(decodeGeneratedEvent(name, e)))))`. `normalise` converts `bigint` to string and sorts keys, since the two decoders may differ in representation.
- **Known differences:** list them in an allow-list inside the test, each with a comment, so the test documents the intended gaps rather than hiding them. Events only one decoder knows are asserted separately.
- **Canonical decoder:** after the test shows where they differ, choose one (the generated one is the likely candidate, because `gen-events.ts` says the hand-written layer is a fallback for specs without event definitions). Then make `decode.ts` a thin wrapper over it. Do this in a separate follow-up PR.
- **Regression pins:** any counterexample `fast-check` finds becomes a fixed example via `fc.assert(..., { examples: [...] })`.

## #399: model-based stateful tests (new `src/__tests__/model.stateful.db.test.ts`)

- **Reference model:** a pure in-memory class in `src/__tests__/model/readModel.ts` that applies the same events as the handlers in `src/indexer/handlers.ts` and exposes a snapshot (names, templates, tokens, admins, orphaned updates). The transitions come from the events spec, covering the interactions the issue lists: name re-claim, template set before mint, update before mint (orphan), admin removal and re-adding.
- **Commands:** `fc.commands` with one command class per event type. Each has `check(model)` (is it valid in this state) and `run(model, real)`, which applies the event to the model and to the real handlers through the existing `indexer.db.test.ts` Postgres harness.
- **Comparison:** after every command, read full state from the database and `expect(db).toEqual(model.snapshot())`.
- **Cost control:** use few runs per CI build (`numRuns: 50`, short sequences) and a larger `numRuns` behind an environment variable for nightly runs. Reset the schema between runs with a truncate.
- **Shrinking:** fast-check shrinks failing sequences automatically. Each minimal sequence is saved as a normal scenario test in `indexer.db.test.ts`.
- **Dependency:** needs the Postgres test database that `indexer.db.test.ts` already uses; the test is skipped when it is unavailable.

## #397: build provenance (`scripts/build.mjs`, `src/routes/health.routes.ts`, `src/server.ts`)

- **Build script:** create `scripts/build.mjs` that runs esbuild (already pinned at 0.24.0) with `define` for `__BUILD_SHA__`, `__BUILD_TIME__`, `__SCHEMA_CHECKSUM__` and `__EVENTS_CHECKSUM__`. The SHA comes from `GIT_SHA` or `git rev-parse HEAD`; the schema checksum is a SHA-256 of the files in `database/`; the events checksum is a SHA-256 of `src/indexer/generated/events.ts`.
- **Fail without a SHA in CI:** when `CI=true` and no SHA is available, exit with an error. In `deploy/Dockerfile`, add `ARG GIT_SHA` and a check that fails the build when it is empty.
- **Endpoint:** add `GET /version` to the health router, returning `{ version, sha, builtAt, schema, events }`, with `RELEASE_VERSION` as `version`.
- **Metric:** a `build_info` gauge with value 1 and labels `version`, `sha` and `schema`, exposed wherever the process serves metrics (adding `prom-client` if none exists).
- **Logging:** print the same fields in the startup log and add them as tags in the `release` option already passed to the error reporter in `src/server.ts`.
- **Tests:** `/version` returns the injected values; a build without a SHA fails in CI mode.

## #398: end-user freshness SLI (`src/indexer/stellar.ts`, `src/cache/index.ts`, `src/middleware/cacheTags.ts`)

- **Measurement point:** `stellar.ts` already records `ledgerClosedAt` for every event. After a page commits and cache invalidation finishes, compute `visible_at - ledgerClosedAt` for each event and observe it in a histogram `event_visibility_seconds` (buckets such as 1, 2, 5, 10, 15, 30, 60, 120).
- **Defining `visible_at`:** the moment the Postgres `NOTIFY` has been issued and the in-process cache has dropped the affected tags (`invalidateTag` in `src/cache/index.ts`). CDN purge completion is added when a purge client exists; until then, document that the SLI covers the cache layer only.
- **SLI:** p95 under 15 seconds over a rolling window. Compute it from a bounded in-memory sample (for example the last 1,000 observations) so `/health` does not need a Prometheus query.
- **Health output:** add a `freshness: { p95Seconds, sliMet, sampleSize }` field to the existing `/health` response in `health.routes.ts`, so the frontend can show a staleness banner when `sliMet` is false. Keep it informational (it must not turn the health check red).
- **Canary:** `scripts/canary.ts` already measures end to end; compare its numbers with the histogram in the runbook.
- **Tests:** feed synthetic `ledgerClosedAt` values with a fake clock and assert histogram buckets and the p95 flag.

## Order

1. Add `fast-check` (and decide on `prom-client`); create `scripts/build.mjs` so `npm run build` works (#397).
2. #400, because the shared arbitraries also help #399.
3. #399 (largest, needs the database).
4. #398 (depends on the metrics decision from step 1).
