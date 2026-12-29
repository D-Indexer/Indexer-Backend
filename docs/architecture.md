# Architecture

Indexer-Backend is the read side of Folder. The
[Folder contract](https://github.com/D-Indexer/Indexer-Contract) on Stellar is the source of
truth; this service turns its events into a Postgres read model and serves it over REST,
and pins portfolio files to IPFS for the [frontend](https://github.com/D-Indexer/Indexer-Frontend).

```mermaid
flowchart LR
  subgraph Stellar
    C[Folder contract]
    RPC[Soroban RPC<br/>getEvents, ~7 day window]
  end
  subgraph Indexer-Backend
    I[Indexer process<br/>src/indexer/main.ts]
    D[Outbox dispatcher<br/>src/outbox/]
    A[API process<br/>src/server.ts]
  end
  DB[(Postgres)]
  K[Kubo / IPFS]
  F[Frontend]
  S[Sinks<br/>noop, log]

  C -- events --> RPC
  I -- poll by cursor --> RPC
  I -- one transaction per page<br/>events + read model + outbox --> DB
  D -- lease rows<br/>FOR UPDATE SKIP LOCKED --> DB
  D -- deliver with retries --> S
  A -- reads --> DB
  A -- add + pin --> K
  F -- REST --> A
  F -- SSE / changes feed --> A
  F -- transactions --> C
```

Two processes share one image and one database. They scale and restart independently, and
the API never talks to the RPC.

| Path                                            | Responsibility                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `src/indexer/rpc.ts`                            | JSON-RPC client for `getEvents` / `getHealth` / `getVersionInfo`: timeouts, retries with backoff, URL redaction   |
| `src/indexer/decode.ts`                         | Decode raw events (Symbol topic, ScVec data) into typed objects                                                   |
| `src/indexer/handlers.ts`                       | One handler per topic, in a registry, applying one decoded event to the read model                                |
| `src/services/cid.ts`                           | CID parsing and normalisation, shared by the indexer and the API                                                  |
| `src/app.ts`, `src/container.ts`                | HTTP app built from explicit dependencies, and the composition root that provides them                            |
| `src/shutdown.ts`                               | Shutdown state, in-flight tracking and connection draining, shared by the API and the indexer                     |
| `src/indexer/stellar.ts`                        | Poll loop, page transactions, cursor, retention-gap handling                                                      |
| `src/indexer/cli.ts`                            | `status`, `reset-cursor`, `healthcheck`                                                                           |
| `src/outbox/`                                   | Transactional outbox: row model, leased dispatcher, retries/backoff, dead-lettering, `noop` and `log` sinks       |
| `src/routes`, `src/controllers`, `src/services` | REST API: routing, validation, SQL                                                                                |
| `src/cache`                                     | In-process LRU cache with per-key TTL and tag invalidation, flushed by indexer NOTIFY messages                    |
| `src/jobs`                                      | Postgres-leased background job runner: cron schedules, retries with backoff, per-job concurrency                  |
| `src/cli/moderation.ts`                         | `hide` / `flag` / `unhide` / `list` moderation commands with an audit trail                                       |
| `src/config/env.ts`                             | Zod schema for all configuration; the process exits on invalid config                                             |
| `database/schema.sql`                           | The only schema definition; applied by `npm run db:migrate`, the indexer at startup and the compose Postgres init |

## Events

The contract's event format is defined in Indexer-Contract
[`docs/EVENTS.md`](https://github.com/D-Indexer/Indexer-Contract/blob/main/docs/EVENTS.md).
Every event has one `Symbol` topic and an `ScVec` of data fields. Fields are decoded by
position; trailing fields are ignored because the contract only appends.

| Topic       | Data (in order)                                                    | Effect                                                                      |
| ----------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `init`      | `admin`                                                            | insert into `admins`; append `admin_changes`                                |
| `adm_add`   | `admin`, `new_admin`                                               | insert `new_admin` into `admins`; append `admin_changes`                    |
| `adm_rm`    | `admin`, `target`                                                  | delete `target` from `admins`; append `admin_changes`                       |
| `folder_cl` | `owner`, `folder_name`                                             | upsert `folders`                                                            |
| `tmpl_reg`  | `template_id: u32`, `metadata_uri`, `creator` (appended; optional) | upsert `templates`; append `template_versions`                              |
| `tmpl_set`  | `owner`, `template_id: u32`                                        | set `folders.template_id` and `portfolios.template_id`                      |
| `port_mint` | `owner`, `template_id: u32`, `ipfs_cid`                            | upsert `portfolios`; set `folders.template_id`; append `portfolio_versions` |
| `port_upd`  | `owner`, `ipfs_cid`                                                | update `portfolios.ipfs_cid`; append `portfolio_versions`                   |

Timestamps (`claimed_at`, `minted_at`, `updated_at`, …) are the event's `ledgerClosedAt`.
Unknown topics are stored with status `ignored`, so new contract events don't break the
indexer.

To support a new event: add a case to `decode.ts` and a handler to the registry in
`handlers.ts` (a topic without one doesn't compile), a table or column to
`database/schema.sql` if needed, and tests in `decode.test.ts` and `handlers.db.test.ts`.

Handlers receive an `ApplyContext` (transaction, network, contract, event id, ledger, close
time) and keep no state of their own, so pages of different contracts can be applied
concurrently. An update that matches no row returns `orphaned`; the outcome of every event is
stored in `contract_events.status`. An orphan is re-applied once its parent row exists,
unless the parent already carries newer state.

## How indexing works

1. **Pick a start.** Use the saved RPC paging cursor if there is one. Otherwise use a
   ledger set by `reset-cursor`, then `INDEXER_START_LEDGER`, then the oldest ledger the
   RPC retains.
2. **Fetch a page** with `getEvents`, filtered to `FOLDER_CONTRACT_ID`
   (`INDEXER_PAGE_LIMIT` events).
3. **Write the page in one transaction.** Each event is inserted into `contract_events`
   keyed by its RPC event id (a TOID encoding ledger, transaction, operation and event
   index) with `ON CONFLICT DO NOTHING`. Only newly inserted events are applied to the read
   model. For each applied event, one `outbox` row is written per registered subscriber
   type. The new cursor is written in the same transaction.
4. **Repeat** while pages are full, then sleep `INDEXER_POLL_INTERVAL_MS`.
5. **Enrich transactions** (unless `INDEXER_ENRICH_TRANSACTIONS=false`). After each tick,
   up to `INDEXER_ENRICH_BATCH_SIZE` `tx_hash` values in `contract_events` that have no
   `transactions` row are fetched with `getTransaction`, decoded with the SDK (fee-bump and
   muxed sources included) and stored. `indexer_state.enrichment_cursor` tracks the last
   hash processed. Enrichment failures never affect event indexing.

What this guarantees:

- **Idempotent.** Replaying a page after a crash, or rewinding the cursor, skips events
  already stored. The read model only changes once per event.
- **Atomic.** A failure anywhere in a page rolls back its events, read-model writes, outbox
  rows and cursor together, and the page is retried. A rolled-back page therefore produces
  no outbox rows.
- **No poison pills.** An event that can't be decoded, or that Postgres rejects
  deterministically (constraint or data error), is stored with status `rejected` and its
  error, and indexing continues. `SELECT * FROM contract_events WHERE status = 'rejected'`
  lists them.
- **The cursor always advances.** The RPC returns a cursor even for an empty page, so a quiet
  contract doesn't leave the cursor behind the retention window.
- **Backoff.** RPC calls are retried 3× for timeouts, network errors, 429 and 5xx. Failed
  polls back off exponentially up to `INDEXER_MAX_BACKOFF_MS`.

### Commit-time notification

At the end of each page transaction the indexer runs
`SELECT pg_notify('folder_indexed', <json>)`. The payload carries the new `last_ledger` and a
compact list of affected entity keys (for example `folder:<owner>`, `portfolio:<owner>`,
`template:<id>`). The list is truncated to stay under Postgres's 8,000-byte payload limit;
when it would overflow, the payload instead sets a `full_refresh` flag and consumers must
re-read all state.

Postgres delivers `NOTIFY` only when the transaction commits, so a committed page produces
exactly one notification and a rolled-back page produces none. The API exposes
`subscribeIndexed(handler)` in `src/db/listen.ts`, which holds a dedicated `LISTEN`
connection that reconnects automatically. Notifications can be missed while that connection
is down (including during a reconnect), so consumers must not treat the stream as a log:
on every reconnect the listener emits a resync signal and handlers re-read state from
Postgres rather than assuming they saw every change.

### Retention window

Soroban RPC only serves recent ledgers (testnet: 120,960 ledgers, about 7 days). If the
saved cursor falls outside that window, for example after the indexer has been down for a
week, the events in between are no longer available from `getEvents`. By default the indexer
halts and reports `retention_gap`; see [operations](operations.md#retention-gap). Backfilling
from archive data is not implemented yet.

## Transactional outbox

See [ADR-0005](adr/0005-outbox-vs-notify.md) for why side effects use the outbox while
`NOTIFY` is reserved for cache invalidation.

Downstream side effects (webhooks, cache purges, message-bus publishing) must act on
exactly the events that were committed, never on events from a rolled-back page, and must
not be lost if the process crashes after commit. Both are handled by a transactional
outbox.

- **Write.** Inside the page transaction, each applied event inserts one `outbox` row per
  registered subscriber type. Rows are only written for newly applied events, so replaying
  a page does not duplicate them.
- **Dispatch.** The dispatcher runs in the indexer process. It leases a batch of pending
  rows with `SELECT … FOR UPDATE SKIP LOCKED`, so multiple dispatchers (for example during
  a rolling restart) never deliver the same row concurrently. Leases expire, so a crashed
  dispatcher's rows are picked up again.
- **Delivery.** Each leased row is handed to the sink registered for its subscriber type.
  Failures are retried with exponential backoff up to a maximum attempt count, after which
  the row moves to the `dead_letter` state and is no longer retried. Inspect dead letters
  with `SELECT * FROM outbox WHERE status = 'dead_letter'`.
- **Guarantee.** Delivery is **at-least-once**: a crash after commit but before delivery
  leaves the row pending, and it is delivered on restart. A crash after delivery but before
  the row is marked delivered causes a redelivery, so sinks must be idempotent.
- **Idempotency key.** Every row carries a stable `idempotency_key` derived from the event
  id and the subscriber type. It is identical across retries and redeliveries; sinks should
  deduplicate on it.
- **Sinks.** `noop` discards the payload (useful for wiring and tests) and `log` writes it
  to the process log. New sinks register against a subscriber type.

The SSE stream and the changes feed read committed rows from Postgres (the read model and
`contract_events`), not from the outbox, so they never observe uncommitted or rolled-back
events. The outbox is the delivery path for external systems.

## Data model

| Table                 | Key                         | Source                                                                                                                                           |
| --------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contract_events`     | RPC event id                | every event: ledger, close time, tx hash, raw topic/value XDR, decoded data, status, error, TOID (`toid`, `tx_order`, `op_order`, `event_index`) |
| `folders`             | `owner` (unique `name`)     | `folder_cl`, `tmpl_set`, `port_mint`                                                                                                             |
| `folder_name_history` | `(name, owner, claimed_at)` | `folder_cl` (every claim, including names later moved to another owner)                                                                          |
| `templates`           | `id`                        | `tmpl_reg`                                                                                                                                       |
| `portfolios`          | `owner`                     | `port_mint`, `port_upd`, `tmpl_set`                                                                                                              |
| `portfolio_versions`  | `(owner, version)`          | `port_mint`, `port_upd`: owner, version number, cid, template id, event id, time                                                                 |
| `template_versions`   | `(id, version)`             | `tmpl_reg`: template id, version number, metadata uri, creator, event id, time                                                                   |
| `admins`              | `address`                   | `init`, `adm_add`, `adm_rm`                                                                                                                      |
| `indexer_state`       | `key`                       | `cursor`, `last_ledger`, `last_success_at`, `status`, `last_error`, `start_ledger`, `last_gap`                                                   |
| `moderation`          | `(entity_type, key)`        | operator actions: `hidden` / `flagged`, reason, actor, timestamps                                                                                |
| `jobs`                | `id`                        | job runner state: name, payload, run at, attempts, lease owner/expiry, status, last error                                                        |

Template ids are `BIGINT` because the contract uses `u32`. There are no foreign keys between
`folders` and `portfolios`: an indexer that starts partway through history can see a mint
whose claim is outside the window.

### Read-model digest

`ledger_digests` holds a rolling SHA-256 so two indexers can be compared without diffing
tables. It is updated in the page transaction, once per applied event:

`digest = hex(sha256(previous digest || encode({ id, ledger, topic, rows })))`

`rows` holds the `folders`, `portfolios`, `templates` or `admins` rows the event touched, as
the handler left them. The digest stored for a ledger is the one after its last event;
chaining per event makes it independent of page boundaries. Ledgers without applied events
have no row and keep the previous digest. History tables are not covered.

Canonical encoding: JSON without whitespace; object keys sorted; `undefined` and the TTL
columns (`live_until_ledger`, `ttl_checked_at`) omitted; timestamps as ISO 8601 UTC with
milliseconds; `BIGINT` as strings; CIDv0 rewritten as CIDv1 base32.

Digests are only comparable between indexers that started at the same ledger. Compare
`indexer.digest` in `/health`, or run `npm run indexer -- digest --at-ledger N` on both sides
and bisect on `N` to find the first ledger that differs.

### Version history and validity ranges

`portfolios.ipfs_cid` and `templates.metadata_uri` are overwritten in place, so the previous
values are kept in `portfolio_versions` and `template_versions`. Handlers append a row in the
same page transaction as the current-state write, keyed by `(owner, version)` or
`(id, version)`. Version numbers start at 1 and are dense: each applied event increments the
previous version by one, and because only newly inserted `contract_events` are applied,
replay never creates gaps or duplicates. The same history can be derived from
`contract_events` by the backfill script, which must produce rows identical to live
indexing.

History rows also carry a validity range `[from_ledger, to_ledger)`: `from_ledger` is the
ledger of the event that produced the value and `to_ledger` is the ledger of the next version
(or `NULL` for the current one). This makes point-in-time reads a single indexed lookup —
`?atLedger=L` selects the row with `from_ledger <= L < to_ledger` — and is backed by btree
indexes on `(owner, from_ledger)` (and the template equivalent). Requests for a ledger before
the earliest indexed ledger or after `last_ledger` are rejected with `400`.

## Architecture decision records

Settled design choices are recorded as [MADR](https://adr.github.io/madr/) decision records in
[`docs/adr/`](adr/). Each ADR states the context, the options considered and the
consequences, so contributors can see why a choice was made instead of relitigating it.
Changes labelled `architecture` require a new or updated ADR (see the PR template).

| ADR | Decision |
| --- | --- |
| [ADR-0001](adr/0001-partitioning-strategy.md) | Partitioning strategy for events and read-model tables |
| [ADR-0002](adr/0002-raw-xdr-storage.md) | Store raw event XDR alongside decoded data |
| [ADR-0003](adr/0003-cid-normalisation.md) | CID normalisation model for IPFS CIDs |
| [ADR-0004](adr/0004-single-writer-locking.md) | Single-writer locking for the indexer and job runner |
| [ADR-0005](adr/0005-outbox-vs-notify.md) | Transactional outbox for side effects, `NOTIFY` for cache invalidation |
| [ADR-0006](adr/0006-pgbouncer-constraints.md) | PgBouncer constraints on pooling, prepared statements and `LISTEN` |

## Design decisions

- **Network isolation.** Each process derives a SHA-256 network id from
  `STELLAR_NETWORK_PASSPHRASE`. Database primary keys for events and read-model rows include
  that network id. API selection uses `?network=`, then `X-Stellar-Network`, then a `testnet`
  subdomain/path prefix, then `API_NETWORK_DEFAULT`; every read is filtered by the selected network.
  Responses carry `Vary: X-Stellar-Network, X-Forwarded-Host`, and the network is part of ETags
  and surrogate keys, so a shared cache never serves one network's response for another.
- **Multiple contracts.** `FOLDER_CONTRACT_IDS` is an ordered, comma-separated contract list.
  `FOLDER_CONTRACT_IDS=C1:ledger,C2:ledger` and `FOLDER_CONTRACT_START_LEDGERS=C1=ledger,C2=ledger`
  provide per-contract starting ledgers. The RPC receives all contracts in one filter and
  uses one shared paging cursor. `contract_id` is stored on events and read-model rows;
  for conflicting redeploy state, events are applied in RPC ledger order, so the latest
  ledger-close event wins.

- **Identical reads are coalesced.** Concurrent requests for the same folder, portfolio or
  template share one database query (`coalesce` in `src/cache/index.ts`), so a burst on a
  popular folder uses one pool connection. The key is the route, the selected network and the
  normalised parameters. The result is not kept after the query settles, so this adds no
  staleness. `getOrSet` coalesces cache misses the same way and keeps the TTL. The `coalesced`
  counter in the cache `stats()` counts the reads that did not need their own query.
- **The ledger is the source of truth.** Postgres is a rebuildable read model. Every
  applied event is kept in `contract_events` with its raw XDR.
- **Side effects go through the outbox.** Nothing is emitted directly from the indexing
  loop; rows are committed with the page and delivered at-least-once by the dispatcher.
- **Raw RPC, SDK for XDR.** The SDK's `getEvents` replaces `contractId` and `topic` with
  objects. Calling the JSON-RPC method directly keeps the raw XDR we store, and the SDK is
  used only to decode `ScVal`s.
- **Configuration is validated once at startup** (Zod). A misconfigured process exits
  instead of running half-configured.
- **Graceful shutdown.** On SIGTERM the indexer waits for the in-flight page before closing
  the pool, and the API stops accepting connections first. Both stop after
  `SHUTDOWN_TIMEOUT_MS`.
- **Bounded ticks.** Each indexer tick runs under `INDEXER_TICK_TIMEOUT_MS`; on expiry the
  client is released, status becomes `error` and the next tick backs off. Indexer connections
  set Postgres `statement_timeout` and `idle_in_transaction_session_timeout`.
- **Single writer.** Only one indexer process advances the cursor at a time; see
  [ADR-0004](adr/0004-single-writer-locking.md).
- **Database connections.** Pooling, prepared statements and `LISTEN` connections must respect
  PgBouncer; see [ADR-0006](adr/0006-pgbouncer-constraints.md).
