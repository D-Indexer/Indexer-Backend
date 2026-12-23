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

| `STELLAR_NETWORK` | Passphrase                        | Default `STELLAR_RPC_URL`             | `FOLDER_CONTRACT_ID`                                       |
| ----------------- | --------------------------------- | ------------------------------------- | ---------------------------------------------------------- |
| `testnet`         | `Test SDF Network ; September 2015` | `https://soroban-testnet.stellar.org` | `CDDQK74SMH4RB4HYLHM6BYZPTAMDMRISHW5Q274KADVZVFD57K43O6KV` |
| `mainnet`         | `Public Global Stellar Network ; September 2015` | `https://soroban-mainnet.stellar.org` | see `networks.json` (unset until the mainnet deployment)   |
| `futurenet`       | `Test SDF Future Network ; October 2022` | `https://rpc-futurenet.stellar.org`   | see `networks.json`                                        |
| `local`           | `Standalone Network ; February 2017` | `http://localhost:8000/soroban/rpc`   | see `networks.json`                                        |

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
=======

| Variable                     | Value                                                                     |
| ---------------------------- | ------------------------------------------------------------------------- |
| `STELLAR_NETWORK`            | `testnet`                                                                 |
| `STELLAR_RPC_URL`            | `https://soroban-testnet.stellar.org`                                     |
| `STELLAR_NETWORK_PASSPHRASE` | `Test SDF Network ; September 2015`                                       |
| `FOLDER_CONTRACT_ID`         | `CDDQK74SMH4RB4HYLHM6BYZPTAMDMRISHW5Q274KADVZVFD57K43O6KV`                |
| `INDEXER_START_LEDGER`       | `5647760` (deployment ledger; only useful while the RPC still retains it) |

The contract ID comes from [`deployments/testnet.json`](https://github.com/D-Indexer/Indexer-Contract/blob/main/deployments/testnet.json)
in Indexer-Contract. Update it here and in `.env.example` when the contract is redeployed.

<!-- BEGIN GENERATED CONFIG -->
<!-- END GENERATED CONFIG -->

When you add a variable, add it to the schema in
[`src/config/env.ts`](../src/config/env.ts) with its description, default and example,
then run `npm run docs:config` to regenerate this page and `.env.example`. CI fails when
the generated output differs from the committed files.

<!-- BEGIN GENERATED CONFIG TABLE -->

| Variable | Description | Required | Default | Example | Secret |
| --- | --- | --- | --- | --- | --- |
| `API_DATABASE_URL` | Database connection string for the API process. Falls back to DATABASE_URL. | No | — | `postgres://postgres:postgres@localhost:5432/folder` | Yes |
| `API_NETWORK_DEFAULT` | Default network passphrase advertised by the API when a request does not specify one. | No | — | `Test SDF Network ; September 2015` | No |
| `CACHE_DEFAULT_TTL_MS` | Default time-to-live in milliseconds for in-process cache entries. | No | `30000` | `30000` | No |
| `CACHE_MAX_SIZE` | Maximum number of entries kept in the in-process cache. | No | `1000` | `1000` | No |
| `CORS_ORIGIN` | Comma-separated list of allowed CORS origins, or * to allow all. Required in production. | No | — | `https://app.example.com` | No |
| `DATABASE_DIRECT_URL` | Direct (non-pooled) PostgreSQL connection string for session-scoped work: LISTEN, migrations and any session-level locks. Set this when DATABASE_URL points at PgBouncer in transaction mode. Falls back to DATABASE_URL. See docs/database-connections.md. | No | — | `postgres://postgres:postgres@db-primary:5432/folder` | Yes |
| `DATABASE_URL` | PostgreSQL connection string used by the API and indexer. | Yes | — | `postgres://postgres:postgres@localhost:5432/folder` | Yes |
| `DB_CONNECTION_TIMEOUT_MS` | Timeout in milliseconds when acquiring a PostgreSQL connection. | No | `5000` | `5000` | No |
| `DB_HOST` | Deprecated alias: Postgres host, combined with DB_PORT/DB_USER/DB_PASSWORD/DB_NAME into DATABASE_URL. Prefer DATABASE_URL directly. | No | — | `localhost` | No |
| `DB_IDLE_TIMEOUT_MS` | Idle timeout in milliseconds for pooled PostgreSQL connections. | No | `30000` | `30000` | No |
| `DB_MAX_CONNECTIONS` | Maximum number of PostgreSQL connections in the pool. | No | `10` | `10` | No |
| `DB_NAME` | Deprecated alias: Postgres database name. See DB_HOST. | No | — | `folder` | No |
| `DB_PASSWORD` | Deprecated alias: Postgres password. See DB_HOST. | No | — | `postgres` | Yes |
| `DB_POOL_MAX` | Deprecated alias for DB_MAX_CONNECTIONS. | No | — | `10` | No |
| `DB_PORT` | Deprecated alias: Postgres port. See DB_HOST. | No | — | `5432` | No |
| `DB_USER` | Deprecated alias: Postgres user. See DB_HOST. | No | — | `postgres` | No |
| `ERROR_TRACKING_DSN` | DSN for the error-tracking integration. Unset disables error reporting. | No | — | `https://examplePublicKey@o0.ingest.example.com/0` | Yes |
| `FEDERATION_DOMAIN` | Domain name advertised in stellar.toml federation responses. | No | `folder` | `folder.example.com` | No |
| `FOLDER_CONTRACT_ID` | Contract address (C..., 56 characters) of the deployed Folder contract. | Yes | — | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` | No |
| `HEALTHCHECK_DATABASE_TIMEOUT_MS` | Timeout in milliseconds for the database probe used by the health endpoint. | No | `2000` | `2000` | No |
| `INDEXER_DATABASE_URL` | Database connection string for the indexer process. Falls back to DATABASE_URL. | No | — | `postgres://postgres:postgres@localhost:5432/folder` | Yes |
| `INDEXER_MAX_BACKOFF_MS` | Maximum backoff in milliseconds between indexer retries. | No | `60000` | `60000` | No |
| `INDEXER_ON_RETENTION_GAP` | Behaviour when the indexer falls behind the RPC retention window: halt or skip. | No | `halt` | `halt` | No |
| `INDEXER_PAGE_LIMIT` | Maximum number of contract events fetched per indexer page (1-10000). | No | `200` | `200` | No |
| `INDEXER_POLL_INTERVAL_MS` | Interval in milliseconds between indexer polls for new ledgers. | No | `5000` | `5000` | No |
| `INDEXER_STALE_AFTER_MS` | Age in milliseconds after which the indexer is considered stale by health checks. | No | `120000` | `120000` | No |
| `INDEXER_START_LEDGER` | Ledger to start indexing from when no checkpoint exists. Defaults to the latest ledger. | No | — | `1234567` | No |
| `IPFS_API` | Deprecated alias for IPFS_API_URL. | No | — | `http://localhost:5001` | No |
| `IPFS_API_URL` | IPFS HTTP API endpoint used to pin and upload content. | Yes | — | `http://localhost:5001/api/v0` | No |
| `IPFS_API_URL_LEGACY` | Deprecated, unused alias kept for backward compatibility. Prefer IPFS_API_URL. | No | — | `http://localhost:5001` | No |
| `IPFS_GATEWAY` | Public IPFS gateway used to build content URLs. | Yes | — | `http://localhost:8080/ipfs` | No |
| `IPFS_TIMEOUT_MS` | Timeout in milliseconds for IPFS API requests. | No | `30000` | `30000` | No |
| `IPFS_URL` | Deprecated alias for IPFS_API_URL. | No | — | `http://localhost:5001` | No |
| `KUBO_URL` | Deprecated alias for IPFS_API_URL. | No | — | `http://localhost:5001` | No |
| `LOG_LEVEL` | Minimum log level emitted by the logger. | No | `info` | `info` | No |
| `NODE_ENV` | Runtime environment. Controls production-only validation rules. | No | `development` | `production` | No |
| `PORT` | HTTP port the API server listens on. | No | `3000` | `3000` | No |
| `REQUEST_BODY_LIMIT` | Maximum accepted request body size (express body-parser syntax). | No | `1mb` | `1mb` | No |
| `RPC_TIMEOUT_MS` | Deprecated alias for STELLAR_RPC_TIMEOUT_MS. | No | — | `10000` | No |
| `RPC_URL` | Deprecated alias for STELLAR_RPC_URL. | No | — | `https://soroban-testnet.stellar.org` | No |
| `SHUTDOWN_TIMEOUT_MS` | Grace period in milliseconds for in-flight work during graceful shutdown. | No | `10000` | `10000` | No |
| `STELLAR_NETWORK` | Named network profile (testnet, mainnet, futurenet, local). Required in production. | No | — | `testnet` | No |
| `STELLAR_NETWORK_PASSPHRASE` | Stellar network passphrase used to sign and verify transactions. | No | `Test SDF Network ; September 2015` | `Test SDF Network ; September 2015` | No |
| `STELLAR_RPC_HEADERS` | JSON object of extra headers sent with every Stellar RPC request (e.g. an API key). | No | — | `{"Authorization":"Bearer ..."}` | Yes |
| `STELLAR_RPC_HEADERS_FILE` | Path to a file containing the STELLAR_RPC_HEADERS JSON (wins over STELLAR_RPC_HEADERS). | No | — | `/run/secrets/rpc_headers` | No |
| `STELLAR_RPC_TIMEOUT_MS` | Timeout in milliseconds for individual Stellar RPC requests. | No | `10000` | `10000` | No |
| `STELLAR_RPC_URL` | Soroban RPC endpoint used to read contract state and events. | Yes | — | `https://soroban-testnet.stellar.org` | No |
| `STELLAR_RPC_URLS` | Comma-separated list of Soroban RPC endpoints to try in order. Overrides STELLAR_RPC_URL. | No | — | `https://soroban-testnet.stellar.org` | No |
| `STREAM_MAX_CONNECTIONS_PER_IP` | Maximum concurrent SSE (/stream) connections allowed per client IP. | No | `5` | `5` | No |
| `TRUST_PROXY` | Express 'trust proxy' setting: a hop count, comma-separated trusted CIDRs, 'true' or 'false'. Required in production behind a load balancer so req.ip is correct. | No | — | `1` | No |
| `UPLOAD_MAX_CONCURRENT` | Maximum number of concurrent upload requests processed at once. Unset disables the limit. | No | — | `10` | No |

<!-- END GENERATED CONFIG TABLE -->
