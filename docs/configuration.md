# Configuration

The API (`src/server.ts`) and the indexer (`src/indexer/main.ts`) read the same
environment variables. Both validate them with the Zod schema in
[`src/config/env.ts`](../src/config/env.ts) at startup and exit with a message
naming every invalid variable, for example:

```text
Invalid environment configuration: FOLDER_CONTRACT_ID: FOLDER_CONTRACT_ID is required
(testnet: CDDQK74SMH4RB4HYLHM6BYZPTAMDMRISHW5Q274KADVZVFD57K43O6KV). See docs/configuration.md
```

Copy [`.env.example`](../.env.example) to `.env` for local runs; it is preset for testnet.

## Network profiles

`STELLAR_NETWORK` selects a network profile. A profile bundles the network
passphrase, the default Soroban RPC URL and the deployed contract ID, so a
deployment is tied to exactly one network instead of relying on several
independent variables agreeing with each other.

| `STELLAR_NETWORK` | Passphrase                                       | Default `STELLAR_RPC_URL`             | `FOLDER_CONTRACT_ID`                                       |
| ----------------- | ------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------- |
| `testnet`         | `Test SDF Network ; September 2015`              | `https://soroban-testnet.stellar.org` | `CDDQK74SMH4RB4HYLHM6BYZPTAMDMRISHW5Q274KADVZVFD57K43O6KV` |
| `mainnet`         | `Public Global Stellar Network ; September 2015` | `https://soroban-mainnet.stellar.org` | see `networks.json` (unset until the mainnet deployment)   |
| `futurenet`       | `Test SDF Future Network ; October 2022`         | `https://rpc-futurenet.stellar.org`   | see `networks.json`                                        |
| `local`           | `Standalone Network ; February 2017`             | `http://localhost:8000/soroban/rpc`   | see `networks.json`                                        |

The profile values live in [`src/config/networks.json`](../src/config/networks.json),
which is synced from the `deployments/*.json` files in
[Indexer-Contract](https://github.com/D-Indexer/Indexer-Contract). Update it there
and in `.env.example` when a contract is redeployed.

### Overrides

Individual variables still override the profile values:

- `STELLAR_RPC_URL` overrides the profile's default RPC URL.
- `STELLAR_NETWORK_PASSPHRASE` overrides the profile's passphrase.
- `FOLDER_CONTRACT_ID` overrides the profile's contract ID.

Overrides must stay consistent with the selected profile. Mixing values from
different profiles — for example a mainnet contract ID with the testnet
passphrase, or a testnet RPC URL under `STELLAR_NETWORK=mainnet` — fails
validation at startup with an error naming the offending variable. A passphrase
or RPC URL that does not belong to any known profile is rejected the same way.

### Production

In `NODE_ENV=production`, `STELLAR_NETWORK` must be set explicitly; there is no
default profile. The resolved network is exposed as `network` in the responses
of `GET /` and `GET /health`, so a deployment's network can be verified without
reading its environment.

## Testnet values

| Variable                     | Value                                                                     |
| ---------------------------- | ------------------------------------------------------------------------- |
| `STELLAR_NETWORK`            | `testnet`                                                                 |
| `STELLAR_RPC_URL`            | `https://soroban-testnet.stellar.org`                                     |
| `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015`                                       |
| `FOLDER_CONTRACT_ID`         | `CDDQK74SMH4RB4HYLHM6BYZPTAMDMRISHW5Q274KADVZVFD57K43O6KV`                |
| `INDEXER_START_LEDGER`       | `5647760` (deployment ledger; only useful while the RPC still retains it) |

The contract ID comes from [`deployments/testnet.json`](https://github.com/D-Indexer/Indexer-Contract/blob/main/deployments/testnet.json)
in Indexer-Contract. Update it here and in `.env.example` when the contract is redeployed.

<!-- prettier-ignore-start -->
<!-- BEGIN GENERATED CONFIG TABLE -->

| Variable | Description | Required | Default | Example | Secret |
| --- | --- | --- | --- | --- | --- |
| `API_CACHE_MAX_AGE_S` | Public API cache max age in seconds. | No | `0` | — | No |
| `API_CACHE_SWR_S` | Public API stale-while-revalidate window in seconds. | No | `0` | — | No |
| `API_DATABASE_URL` | Optional database URL dedicated to API reads and writes. | No | — | — | Yes |
| `API_NETWORK_DEFAULT` | Network passphrase used by API responses when not overridden. | No | — | — | No |
| `CACHE_DEFAULT_TTL_MS` | CACHE_DEFAULT_TTL_MS configuration value. | No | — | — | No |
| `CACHE_MAX_SIZE` | CACHE_MAX_SIZE configuration value. | No | — | — | No |
| `CORS_ORIGIN` | Comma-separated list of allowed CORS origins, or * to allow all. Required in production. | No | — | `https://app.example.com` | No |
| `DATABASE_DIRECT_URL` | Direct (non-pooled) PostgreSQL connection string for session-scoped work: LISTEN, migrations and any session-level locks. Set this when DATABASE_URL points at PgBouncer in transaction mode. Falls back to DATABASE_URL. See docs/database-connections.md. | No | — | `postgres://postgres:postgres@db-primary:5432/folder` | Yes |
| `DATABASE_READ_URL` | DATABASE_READ_URL configuration value. | No | — | — | No |
| `DATABASE_URL` | PostgreSQL connection string used by the API and indexer. | Yes | — | `postgres://postgres:postgres@localhost:5432/folder` | Yes |
| `DB_CONNECTION_TIMEOUT_MS` | Timeout in milliseconds when acquiring a PostgreSQL connection. | No | `5000` | `5000` | No |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | Postgres idle-in-transaction timeout in milliseconds. | No | `30000` | — | No |
| `DB_IDLE_TIMEOUT_MS` | Idle timeout in milliseconds for pooled PostgreSQL connections. | No | `30000` | `30000` | No |
| `DB_MAX_CONNECTIONS` | Maximum number of PostgreSQL connections. Deprecated alias: DB_POOL_MAX. | No | `10` | `10` | No |
| `DB_POOL_RETRY_AFTER_S` | Retry-After value returned when database load shedding is active. | No | `1` | — | No |
| `DB_POOL_SHED_THRESHOLD` | Waiting database operations that trigger request shedding. | No | `10` | — | No |
| `DB_REPLICA_MAX_LAG_MS` | DB_REPLICA_MAX_LAG_MS configuration value. | No | — | — | No |
| `DB_STATEMENT_TIMEOUT_MS` | Postgres statement timeout in milliseconds. | No | `30000` | — | No |
| `DB_WAIT_MAX_DELAY_MS` | Maximum delay between database readiness retries. | No | `250` | — | No |
| `DB_WAIT_TIMEOUT_MS` | Maximum time to wait for database availability during startup. | No | `10000` | — | No |
| `ERROR_TRACKING_DSN` | Optional error reporting service endpoint. | No | — | — | Yes |
| `FEDERATION_DOMAIN` | FEDERATION_DOMAIN configuration value. | No | — | — | No |
| `FLAGS_UPDATED_BY` | FLAGS_UPDATED_BY configuration value. | No | — | — | No |
| `FOLDER_CONTRACT_ID` | Contract address (C..., 56 characters) of the deployed Folder contract. | Yes | — | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | No |
| `FOLDER_CONTRACT_IDS` | Optional comma-separated contract identifiers with per-contract start ledgers. | No | — | — | No |
| `HEALTHCHECK_CACHE_MS` | Duration to reuse dependency health probe results. | No | `5000` | — | No |
| `HEALTHCHECK_DATABASE_TIMEOUT_MS` | Timeout in milliseconds for the database probe used by the health endpoint. | No | `2000` | `2000` | No |
| `HEALTHCHECK_IPFS_TIMEOUT_MS` | Timeout for the Kubo health probe. | No | `2000` | — | No |
| `INDEXER_DATABASE_URL` | Optional database URL dedicated to indexer writes. | No | — | — | Yes |
| `INDEXER_HTTP_PORT` | INDEXER_HTTP_PORT configuration value. | No | — | — | No |
| `INDEXER_MAX_BACKOFF_MS` | Maximum backoff in milliseconds between indexer retries. | No | `60000` | `60000` | No |
| `INDEXER_MAX_GAP_RESUME_ATTEMPTS` | INDEXER_MAX_GAP_RESUME_ATTEMPTS configuration value. | No | — | — | No |
| `INDEXER_MAX_PAGES_PER_TICK` | INDEXER_MAX_PAGES_PER_TICK configuration value. | No | — | — | No |
| `INDEXER_ON_RETENTION_GAP` | Behaviour when the indexer falls behind the RPC retention window: halt or skip. | No | `halt` | `halt` | No |
| `INDEXER_PAGE_LIMIT` | Maximum number of contract events fetched per indexer page (1-10000). | No | `200` | `200` | No |
| `INDEXER_POLL_INTERVAL_MS` | Interval in milliseconds between indexer polls for new ledgers. | No | `5000` | `5000` | No |
| `INDEXER_RPC_VERSION_POLICY` | INDEXER_RPC_VERSION_POLICY configuration value. | No | — | — | No |
| `INDEXER_STALE_AFTER_MS` | Age in milliseconds after which the indexer is considered stale by health checks. | No | `120000` | `120000` | No |
| `INDEXER_START_LEDGER` | Ledger to start indexing from when no checkpoint exists. Defaults to the latest ledger. | No | — | `1234567` | No |
| `INDEXER_TICK_TIMEOUT_MS` | Maximum duration for one indexer tick. | No | `30000` | — | No |
| `INDEXER_TICK_WINDOW_MULTIPLIER` | INDEXER_TICK_WINDOW_MULTIPLIER configuration value. | No | — | — | No |
| `IPFS_API_AUTH` | IPFS_API_AUTH configuration value. | No | — | — | No |
| `IPFS_API_URL` | IPFS HTTP API endpoint. Deprecated aliases: IPFS_URL, KUBO_URL and IPFS_API. | Yes | — | `http://localhost:5001/api/v0` | No |
| `IPFS_GATEWAY` | Public IPFS gateway used to build content URLs. | Yes | — | `http://localhost:8080/ipfs` | No |
| `IPFS_TIMEOUT_MS` | Timeout in milliseconds for IPFS API requests. | No | `30000` | `30000` | No |
| `IPFS_VERIFY_CID` | Verify uploaded IPFS content identifiers. | No | `true` | — | No |
| `MODERATION_ACTOR` | MODERATION_ACTOR configuration value. | No | — | — | No |
| `NODE_ENV` | Runtime environment. Controls production-only validation rules. | No | `development` | `production` | No |
| `OVERLOAD_LAG_THRESHOLD_MS` | Event-loop lag (p99, in milliseconds) above which requests are shed. | No | `200` | — | No |
| `OVERLOAD_RETRY_AFTER_S` | Retry-After value returned when event-loop load shedding is active. | No | `1` | — | No |
| `PDF_PARSE_TIMEOUT_MS` | Maximum duration for PDF metadata parsing. | No | `30000` | — | No |
| `PORT` | HTTP port the API server listens on. | No | `3000` | `3000` | No |
| `PORTFOLIO_TRANSFERS_ENABLED` | PORTFOLIO_TRANSFERS_ENABLED configuration value. | No | — | — | No |
| `RELEASE_VERSION` | Release identifier attached to error reports. | No | — | — | No |
| `REQUEST_BODY_LIMIT` | Maximum accepted request body size (express body-parser syntax). | No | `1mb` | `1mb` | No |
| `SCHEMA_PATH` | SCHEMA_PATH configuration value. | No | — | — | No |
| `SHUTDOWN_FORCE_CLOSE_MS` | SHUTDOWN_FORCE_CLOSE_MS configuration value. | No | — | — | No |
| `SHUTDOWN_TIMEOUT_MS` | Grace period in milliseconds for in-flight work during graceful shutdown. | No | `10000` | `10000` | No |
| `STELLAR_NETWORK` | Stellar network profile used to resolve RPC, passphrase and contract defaults. | No | — | `testnet` | No |
| `STELLAR_NETWORK_PASSPHRASE` | Stellar network passphrase used to sign and verify transactions. | No | `Test SDF Network ; September 2015` | `Test SDF Network ; September 2015` | No |
| `STELLAR_RPC_HEADERS` | JSON object of headers sent to Stellar RPC endpoints. | No | — | — | Yes |
| `STELLAR_RPC_HEADERS_FILE` | Path to a JSON file containing Stellar RPC headers. | No | — | — | Yes |
| `STELLAR_RPC_TIMEOUT_MS` | Timeout in milliseconds for individual Stellar RPC requests. Deprecated alias: RPC_TIMEOUT_MS. | No | `10000` | `10000` | No |
| `STELLAR_RPC_URL` | Soroban RPC endpoint. Deprecated alias: RPC_URL. | Yes | — | `https://soroban-testnet.stellar.org` | No |
| `STELLAR_RPC_URLS` | Comma-separated ordered failover RPC endpoints. | No | — | `https://soroban-testnet.stellar.org` | No |
| `STREAM_MAX_CONNECTIONS_PER_IP` | STREAM_MAX_CONNECTIONS_PER_IP configuration value. | No | — | — | No |
| `TEST_DATABASE_URL` | TEST_DATABASE_URL configuration value. | No | — | — | No |
| `TRUST_PROXY` | Express trusted proxy hop count or comma-separated CIDR list. | No | `false` | — | No |
| `UPLOAD_BUNDLE_MAX_BYTES` | Maximum total bytes in an upload bundle. | No | `52428800` | — | No |
| `UPLOAD_BUNDLE_MAX_FILES` | Maximum number of files in an upload bundle. | No | `20` | — | No |
| `UPLOAD_DAILY_BYTES_QUOTA` | UPLOAD_DAILY_BYTES_QUOTA configuration value. | No | — | — | No |
| `UPLOAD_DAILY_FILE_QUOTA` | UPLOAD_DAILY_FILE_QUOTA configuration value. | No | — | — | No |
| `UPLOAD_IP_HASH_SALT` | UPLOAD_IP_HASH_SALT configuration value. | No | — | — | No |
| `UPLOAD_MAX_CONCURRENT` | Maximum simultaneous upload operations. | No | `4` | — | No |
| `UPLOAD_MAX_IMAGE_PIXELS` | Maximum decoded image pixel count accepted for upload processing. | No | `40000000` | — | No |
| `UPLOAD_MAX_IMAGE_SIDE` | Maximum width or height accepted for uploaded images. | No | `10000` | — | No |
| `USER` | USER configuration value. | No | — | — | No |

<!-- END GENERATED CONFIG TABLE -->
<!-- prettier-ignore-end -->

When you add a variable, add it to the schema in
[`src/config/env.ts`](../src/config/env.ts) with its description, default and example,
then run `npm run docs:config` to regenerate this page and `.env.example`. CI fails when
the generated output differs from the committed files.
