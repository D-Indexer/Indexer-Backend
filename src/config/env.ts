import { readFileSync } from 'node:fs';
import { StrKey } from '@stellar/stellar-base';
import { z } from 'zod';
import networksJson from './networks.json';

const REDACTED = "[REDACTED]";
const SECRET_FIELD = /(URL|PASSWORD|PASS|AUTH|TOKEN|SECRET|SALT|KEY)/i;
const warnedAliases = new Set<string>();

function isSecretField(path: PropertyKey[]): boolean {
  return SECRET_FIELD.test(String(path[0] ?? ''));
}

export function resolveSecretFiles(source: NodeJS.ProcessEnv): {
  env: NodeJS.ProcessEnv;
  issues: Array<{ path: string[]; message: string }>;
} {
  const env = { ...source };
  const issues: Array<{ path: string[]; message: string }> = [];
  for (const [key, value] of Object.entries(source)) {
    if (!key.endsWith('_FILE') || !value) continue;
    const target = key.slice(0, -5);
    if (source[target] !== undefined) {
      issues.push({
        path: [key],
        message: `${target} cannot be set both directly and through a secret file`,
      });
      continue;
    }
    try {
      env[target] = readFileSync(value, 'utf8').trim();
    } catch {
      issues.push({ path: [key], message: 'could not read the configured secret file' });
    }
  }
  return { env, issues };
}

const optionalPositiveInt = z
  .union([z.literal('').transform((): undefined => undefined), z.coerce.number().int().positive()])
  .optional();

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * Documentation metadata for each environment variable.
 *
 * This map is the single source of truth for `docs/configuration.md` and
 * `.env.example` (see `scripts/gen-config-docs.ts`). Every field in
 * `envSchema` must have an entry here; the generator fails otherwise.
 */
export interface EnvVarMeta {
  /** Human readable description of the variable. */
  description: string;
  /** Default value applied by the schema, if any. */
  default?: string;
  /** Example value shown in the docs. */
  example?: string;
  /** Whether the value is sensitive and must not be logged or committed. */
  secret?: boolean;
  /** Whether the variable must be provided (no default). */
  required?: boolean;
}

export const envVarMeta = {
  NODE_ENV: {
    description: 'Runtime environment. Controls production-only validation rules.',
    default: 'development',
    example: 'production',
  },
  PORT: {
    description: 'HTTP port the API server listens on.',
    default: '3000',
    example: '3000',
  },
  DATABASE_URL: {
    description: 'PostgreSQL connection string used by the API and indexer.',
    example: 'postgres://postgres:postgres@localhost:5432/folder',
    secret: true,
    required: true,
  },
  DATABASE_DIRECT_URL: {
    description:
      'Direct (non-pooled) PostgreSQL connection string for session-scoped work: LISTEN, ' +
      'migrations and any session-level locks. Set this when DATABASE_URL points at PgBouncer ' +
      'in transaction mode. Falls back to DATABASE_URL. See docs/database-connections.md.',
    example: 'postgres://postgres:postgres@db-primary:5432/folder',
    secret: true,
  },
  STELLAR_RPC_URL: {
    description: 'Soroban RPC endpoint used to read contract state and events.',
    example: TESTNET_RPC_URL,
    required: true,
  },
  STELLAR_RPC_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for individual Stellar RPC requests.',
    default: '10000',
    example: '10000',
  },
  STELLAR_NETWORK_PASSPHRASE: {
    description: 'Stellar network passphrase used to sign and verify transactions.',
    default: TESTNET_PASSPHRASE,
    example: TESTNET_PASSPHRASE,
  },
  FOLDER_CONTRACT_ID: {
    description: 'Contract address (C..., 56 characters) of the deployed Folder contract.',
    example: TESTNET_CONTRACT_ID,
    required: true,
  },
  IPFS_API_URL: {
    description: 'IPFS HTTP API endpoint used to pin and upload content.',
    example: 'http://localhost:5001/api/v0',
    required: true,
  },
  IPFS_GATEWAY: {
    description: 'Public IPFS gateway used to build content URLs.',
    example: 'http://localhost:8080/ipfs',
    required: true,
  },
  IPFS_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for IPFS API requests.',
    default: '30000',
    example: '30000',
  },
  CORS_ORIGIN: {
    description: 'Comma-separated list of allowed CORS origins, or * to allow all. Required in production.',
    example: 'https://app.example.com',
  },
  CONTENT_ORIGIN: {
    description:
      'Isolated origin (scheme + host) that serves user-uploaded content under /ipfs. ' +
      'Requests for /ipfs on any other host are redirected here. Required in production.',
    example: 'https://content.example.org',
  },
  REQUEST_BODY_LIMIT: {
    description: 'Maximum accepted request body size (express body-parser syntax).',
    default: '1mb',
    example: '1mb',
  },
  STELLAR_RPC_RPS: {
    description: 'Maximum sustained requests per second sent to each Stellar RPC endpoint.',
    default: '10',
    example: '10',
  },
  STELLAR_RPC_BURST: {
    description: 'Requests that may be sent back-to-back to an RPC endpoint after an idle period.',
    default: '1',
    example: '1',
  },
  INDEXER_POLL_INTERVAL_MS: {
    description: 'Interval in milliseconds between indexer polls for new ledgers.',
    default: '5000',
    example: '5000',
  },
  INDEXER_PAGE_LIMIT: {
    description: 'Maximum number of contract events fetched per indexer page (1-10000).',
    default: '200',
    example: '200',
  },
  INDEXER_MAX_PAGE_BYTES: {
    description: 'Approximate byte budget per indexer page; larger RPC responses halve the page limit.',
    default: '16777216',
    example: '16777216',
  },
  INDEXER_START_LEDGER: {
    description: 'Ledger to start indexing from when no checkpoint exists. Defaults to the latest ledger.',
    example: '1234567',
  },
  INDEXER_ON_RETENTION_GAP: {
    description: 'Behaviour when the indexer falls behind the RPC retention window: halt or skip.',
    default: 'halt',
    example: 'halt',
  },
  INDEXER_MAX_BACKOFF_MS: {
    description: 'Maximum backoff in milliseconds between indexer retries.',
    default: '60000',
    example: '60000',
  },
  INDEXER_STALE_AFTER_MS: {
    description: 'Age in milliseconds after which the indexer is considered stale by health checks.',
    default: '120000',
    example: '120000',
  },
  DB_MAX_CONNECTIONS: {
    description: 'Maximum number of PostgreSQL connections in the pool.',
    default: '10',
    example: '10',
  },
  DB_IDLE_TIMEOUT_MS: {
    description: 'Idle timeout in milliseconds for pooled PostgreSQL connections.',
    default: '30000',
    example: '30000',
  },
  DB_CONNECTION_TIMEOUT_MS: {
    description: 'Timeout in milliseconds when acquiring a PostgreSQL connection.',
    default: '5000',
    example: '5000',
  },
  SHUTDOWN_TIMEOUT_MS: {
    description: 'Grace period in milliseconds for in-flight work during graceful shutdown.',
    default: '10000',
    example: '10000',
  },
  HEALTHCHECK_DATABASE_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for the database probe used by the health endpoint.',
    default: '2000',
    example: '2000',
  },
  LOG_LEVEL: {
    description: 'Minimum log level emitted by the logger.',
    default: 'info',
    example: 'info',
  },
  CURSOR_SECRET: {
    description: 'Primary HMAC secret used to sign and verify pagination cursors.',
    example: 'change-me-to-a-32-byte-random-secret',
    secret: true,
  },
  CURSOR_SECRET_PREVIOUS: {
    description: 'Previous HMAC secret accepted during cursor key rotation.',
    example: 'previous-32-byte-random-secret',
    secret: true,
  },

  HTTP_RPC_CONNECTIONS: {
    description: 'Maximum number of pooled keep-alive connections to the Stellar RPC upstream.',
    default: '16',
    example: '16',
  },
  HTTP_RPC_PIPELINING: {
    description: 'Number of pipelined requests per connection for the Stellar RPC dispatcher (1 disables pipelining).',
    default: '1',
    example: '1',
  },
  HTTP_RPC_KEEP_ALIVE_TIMEOUT_MS: {
    description: 'Idle keep-alive timeout in milliseconds for pooled Stellar RPC connections.',
    default: '60000',
    example: '60000',
  },
  HTTP_RPC_HEADERS_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for receiving Stellar RPC response headers.',
    default: '15000',
    example: '15000',
  },
  HTTP_RPC_BODY_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for receiving a Stellar RPC response body.',
    default: '30000',
    example: '30000',
  },
  HTTP_KUBO_CONNECTIONS: {
    description: 'Maximum number of pooled keep-alive connections to the Kubo (IPFS) upstream.',
    default: '8',
    example: '8',
  },
  HTTP_KUBO_PIPELINING: {
    description: 'Number of pipelined requests per connection for the Kubo dispatcher (1 disables pipelining).',
    default: '1',
    example: '1',
  },
  HTTP_KUBO_KEEP_ALIVE_TIMEOUT_MS: {
    description: 'Idle keep-alive timeout in milliseconds for pooled Kubo connections.',
    default: '60000',
    example: '60000',
  },
  HTTP_KUBO_HEADERS_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for receiving Kubo response headers.',
    default: '30000',
    example: '30000',
  },
  HTTP_KUBO_BODY_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for receiving a Kubo response body.',
    default: '60000',
    example: '60000',
  },
  HTTP_WEBHOOK_CONNECTIONS: {
    description: 'Maximum number of pooled keep-alive connections for the webhook dispatcher.',
    default: '32',
    example: '32',
  },
  HTTP_WEBHOOK_PIPELINING: {
    description: 'Number of pipelined requests per connection for the webhook dispatcher (1 disables pipelining).',
    default: '1',
    example: '1',
  },
  HTTP_WEBHOOK_KEEP_ALIVE_TIMEOUT_MS: {
    description: 'Idle keep-alive timeout in milliseconds for pooled webhook connections.',
    default: '30000',
    example: '30000',
  },
  HTTP_WEBHOOK_HEADERS_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for receiving webhook response headers.',
    default: '10000',
    example: '10000',
  },
  HTTP_WEBHOOK_BODY_TIMEOUT_MS: {
    description: 'Timeout in milliseconds for receiving a webhook response body.',
    default: '10000',
    example: '10000',
  },
  HTTP_WEBHOOK_MAX_CONNECTIONS_PER_HOST: {
    description:
      'Strict per-host connection cap for webhook delivery, isolating slow receivers from other HTTP clients.',
    default: '4',
    example: '4',
  },
};

export const STELLAR_NETWORKS = ['testnet', 'mainnet', 'futurenet', 'local'] as const;
export type StellarNetwork = (typeof STELLAR_NETWORKS)[number];

export interface NetworkProfile {
  passphrase: string;
  rpcUrl: string;
  contractId: string;
  /** Allow-listed contract WASM hashes (hex) for this network. */
  wasmHashes: string[];
}

const rawNetworks = networksJson as Record<
  string,
  { networkPassphrase: string; defaultRpcUrl: string; contractId: string; wasmHashes?: string[] }
>;

export const networkProfiles = Object.fromEntries(
  STELLAR_NETWORKS.map((network) => {
    const raw = rawNetworks[network];
    return [
      network,
      {
        passphrase: raw.networkPassphrase,
        rpcUrl: raw.defaultRpcUrl,
        contractId: raw.contractId,
        wasmHashes: raw.wasmHashes ?? [],
      } satisfies NetworkProfile,
    ];
  })
) as Record<StellarNetwork, NetworkProfile>;

/** Deployed Folder contract on Stellar testnet (Indexer-Contract deployments/testnet.json). */
export const TESTNET_CONTRACT_ID = networkProfiles.testnet.contractId;
export const TESTNET_RPC_URL = networkProfiles.testnet.rpcUrl;
export const TESTNET_PASSPHRASE = networkProfiles.testnet.passphrase;
Object.assign(envVarMeta, {
  STELLAR_RPC_URL: {
    description: 'Soroban RPC endpoint. Deprecated alias: RPC_URL.',
    example: TESTNET_RPC_URL,
    required: true,
  },
  STELLAR_RPC_TIMEOUT_MS: {
    description:
      'Timeout in milliseconds for individual Stellar RPC requests. Deprecated alias: RPC_TIMEOUT_MS.',
    default: '10000',
    example: '10000',
  },
  IPFS_API_URL: {
    description: 'IPFS HTTP API endpoint. Deprecated aliases: IPFS_URL, KUBO_URL and IPFS_API.',
    example: 'http://localhost:5001/api/v0',
    required: true,
  },
  DB_MAX_CONNECTIONS: {
    description: 'Maximum number of PostgreSQL connections. Deprecated alias: DB_POOL_MAX.',
    default: '10',
    example: '10',
  },
  STELLAR_NETWORK: {
    description: 'Stellar network profile used to resolve RPC, passphrase and contract defaults.',
    example: 'testnet',
  },
  API_DATABASE_URL: { description: 'Optional database URL dedicated to API reads and writes.', secret: true },
  INDEXER_DATABASE_URL: { description: 'Optional database URL dedicated to indexer writes.', secret: true },
  STELLAR_RPC_URLS: {
    description: 'Comma-separated ordered failover RPC endpoints.',
    example: TESTNET_RPC_URL,
  },
  STELLAR_RPC_HEADERS: { description: 'JSON object of headers sent to Stellar RPC endpoints.', secret: true },
  STELLAR_RPC_HEADERS_FILE: {
    description: 'Path to a JSON file containing Stellar RPC headers.',
    secret: true,
  },
  ERROR_TRACKING_DSN: { description: 'Optional error reporting service endpoint.', secret: true },
  RELEASE_VERSION: { description: 'Release identifier attached to error reports.' },
  API_CACHE_MAX_AGE_S: { description: 'Public API cache max age in seconds.', default: '0' },
  API_CACHE_SWR_S: { description: 'Public API stale-while-revalidate window in seconds.', default: '0' },
  DB_POOL_SHED_THRESHOLD: {
    description: 'Waiting database operations that trigger request shedding.',
    default: '10',
  },
  DB_POOL_RETRY_AFTER_S: {
    description: 'Retry-After value returned when database load shedding is active.',
    default: '1',
  },
  OVERLOAD_LAG_THRESHOLD_MS: {
    description: 'Event-loop lag (p99, in milliseconds) above which requests are shed.',
    default: '200',
  },
  OVERLOAD_RETRY_AFTER_S: {
    description: 'Retry-After value returned when event-loop load shedding is active.',
    default: '1',
  },
  DB_WAIT_TIMEOUT_MS: {
    description: 'Maximum time to wait for database availability during startup.',
    default: '10000',
  },
  DB_WAIT_MAX_DELAY_MS: { description: 'Maximum delay between database readiness retries.', default: '250' },
  API_NETWORK_DEFAULT: { description: 'Network passphrase used by API responses when not overridden.' },
  TRUST_PROXY: {
    description: 'Express trusted proxy hop count or comma-separated CIDR list.',
    default: 'false',
  },
  IPFS_VERIFY_CID: { description: 'Verify uploaded IPFS content identifiers.', default: 'true' },
  HEALTHCHECK_IPFS_TIMEOUT_MS: { description: 'Timeout for the Kubo health probe.', default: '2000' },
  HEALTHCHECK_CACHE_MS: {
    description: 'Duration to reuse dependency health probe results.',
    default: '5000',
  },
  DB_STATEMENT_TIMEOUT_MS: { description: 'Postgres statement timeout in milliseconds.', default: '30000' },
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: {
    description: 'Postgres idle-in-transaction timeout in milliseconds.',
    default: '30000',
  },
  INDEXER_TICK_TIMEOUT_MS: { description: 'Maximum duration for one indexer tick.', default: '30000' },
  FOLDER_CONTRACT_IDS: {
    description: 'Optional comma-separated contract identifiers with per-contract start ledgers.',
  },
  UPLOAD_MAX_IMAGE_PIXELS: {
    description: 'Maximum decoded image pixel count accepted for upload processing.',
    default: '40000000',
  },
  UPLOAD_MAX_IMAGE_SIDE: {
    description: 'Maximum width or height accepted for uploaded images.',
    default: '10000',
  },
  UPLOAD_MAX_CONCURRENT: { description: 'Maximum simultaneous upload operations.', default: '4' },
  UPLOAD_BUNDLE_MAX_FILES: { description: 'Maximum number of files in an upload bundle.', default: '20' },
  UPLOAD_BUNDLE_MAX_BYTES: { description: 'Maximum total bytes in an upload bundle.', default: '52428800' },
  PDF_PARSE_TIMEOUT_MS: { description: 'Maximum duration for PDF metadata parsing.', default: '30000' },
});

/** Network used when STELLAR_NETWORK is not set outside production. */
export const DEFAULT_STELLAR_NETWORK: StellarNetwork = 'testnet';

export function getNetworkProfile(network: StellarNetwork): NetworkProfile {
  return networkProfiles[network];
}

/** Returns the network whose profile owns the given passphrase, if any. */
function networkForPassphrase(passphrase: string): StellarNetwork | undefined {
  return STELLAR_NETWORKS.find((network) => networkProfiles[network].passphrase === passphrase);
}

/** Returns the network whose profile owns the given RPC URL, if any. */
function networkForRpcUrl(rpcUrl: string): StellarNetwork | undefined {
  const normalized = rpcUrl.replace(/\/+$/, '');
  return STELLAR_NETWORKS.find(
    (network) => networkProfiles[network].rpcUrl.replace(/\/+$/, '') === normalized
  );
}

/** Returns the network whose profile owns the given contract id, if any. */
function networkForContractId(contractId: string): StellarNetwork | undefined {
  return STELLAR_NETWORKS.find((network) => networkProfiles[network].contractId === contractId);
}

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development')
      .describe(envVarMeta.NODE_ENV.description),
    STELLAR_NETWORK: z.enum(['testnet', 'mainnet', 'futurenet', 'local']).optional(),
    API_DATABASE_URL: z.string().url().optional(),
    INDEXER_DATABASE_URL: z.string().url().optional(),
    STELLAR_RPC_URLS: z.string().optional(),
    STELLAR_RPC_HEADERS: z.string().optional(),
    STELLAR_RPC_HEADERS_FILE: z.string().optional(),
    RELEASE_VERSION: z.string().optional(),
    ERROR_TRACKING_DSN: z.string().url().optional(),
    API_CACHE_MAX_AGE_S: z.coerce.number().int().min(0).default(0),
    API_CACHE_SWR_S: z.coerce.number().int().min(0).default(0),
    DB_POOL_SHED_THRESHOLD: z.coerce.number().int().positive().default(10),
    DB_POOL_RETRY_AFTER_S: z.coerce.number().int().positive().default(1),
    OVERLOAD_LAG_THRESHOLD_MS: z.coerce.number().int().positive().default(200),
    OVERLOAD_RETRY_AFTER_S: z.coerce.number().int().positive().default(1),
    DB_WAIT_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    DB_WAIT_MAX_DELAY_MS: z.coerce.number().int().positive().default(250),
    CACHE_MAX_SIZE: z.coerce.number().int().positive().default(1000),
    CACHE_DEFAULT_TTL_MS: z.coerce.number().int().positive().default(30_000),
    FEDERATION_DOMAIN: z.string().min(1).default('folder'),
    STREAM_MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().default(20),
    MODERATION_ACTOR: z.string().optional(),
    FLAGS_UPDATED_BY: z.string().optional(),
    USER: z.string().optional(),
    SCHEMA_PATH: z.string().optional(),
    TEST_DATABASE_URL: z.string().url().optional(),
    TRUST_PROXY: z.preprocess(
      (value) => {
        if (value === undefined || value === '' || value === 'false') return false;
        if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
        if (typeof value === 'string' && value.includes('/')) {
          const entries = value.split(',').map((entry) => entry.trim());
          if (
            entries.every((entry) => /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$|^[0-9a-f:]+\/\d{1,3}$/i.test(entry))
          )
            return entries;
        }
        return value;
      },
      z.union([z.boolean(), z.number().int().min(1), z.array(z.string())]).default(false)
    ),
    API_NETWORK_DEFAULT: z.string().optional(),
    IPFS_VERIFY_CID: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((value) => value === 'true' || value === '1'),
    HEALTHCHECK_IPFS_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
    HEALTHCHECK_CACHE_MS: z.coerce.number().int().positive().default(5000),
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    INDEXER_TICK_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    FOLDER_CONTRACT_IDS: z
      .string()
      .optional()
      .transform((value) => value?.split(',').map((entry) => entry.trim().split(':')[0] ?? '') ?? []),
    UPLOAD_MAX_IMAGE_PIXELS: z.coerce.number().int().positive().default(40_000_000),
    UPLOAD_MAX_IMAGE_SIDE: z.coerce.number().int().positive().default(10_000),
    UPLOAD_MAX_CONCURRENT: z.coerce.number().int().positive().default(4),
    UPLOAD_BUNDLE_MAX_FILES: z.coerce.number().int().positive().default(20),
    UPLOAD_BUNDLE_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(50 * 1024 * 1024),
    PDF_PARSE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    PORT: z.coerce.number().int().positive().max(65535).default(3000).describe(envVarMeta.PORT.description),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required').describe(envVarMeta.DATABASE_URL.description),
    DATABASE_DIRECT_URL: z
      .union([
        z.literal('').transform(() => undefined),
        z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_DIRECT_URL must be a postgres:// URL'),
      ])
      .optional()
      .describe(envVarMeta.DATABASE_DIRECT_URL.description),
    STELLAR_RPC_URL: z
      .string({ required_error: `STELLAR_RPC_URL is required (testnet: ${TESTNET_RPC_URL})` })
      .url('STELLAR_RPC_URL must be a valid URL')
      .describe(envVarMeta.STELLAR_RPC_URL.description),
    STELLAR_RPC_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10000)
      .describe(envVarMeta.STELLAR_RPC_TIMEOUT_MS.description),
    STELLAR_NETWORK_PASSPHRASE: z
      .string()
      .min(1)
      .default(TESTNET_PASSPHRASE)
      .describe(envVarMeta.STELLAR_NETWORK_PASSPHRASE.description),
    FOLDER_CONTRACT_ID: z
      .union([
        z.literal('').transform(() => undefined),
        z
          .string()
          .refine(
            (value) => StrKey.isValidContract(value),
            'FOLDER_CONTRACT_ID must be a contract address (C..., 56 characters)'
          ),
      ])
      .optional(),
    IPFS_API_URL: z.string().url('IPFS_API_URL must be a valid URL'),
    IPFS_API_AUTH: z.string().min(1).optional(),
    IPFS_GATEWAY: z.string().url('IPFS_GATEWAY must be a valid URL'),
    IPFS_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    CORS_ORIGIN: z
      .string()
      .optional()
      .transform((value) => value),
    CONTENT_ORIGIN: z
      .union([z.literal('').transform(() => undefined), z.string().url('CONTENT_ORIGIN must be a valid URL')])
      .optional(),
    REQUEST_BODY_LIMIT: z.string().default('1mb'),
    STELLAR_RPC_RPS: z.coerce.number().positive().default(10),
    STELLAR_RPC_BURST: z.coerce.number().int().positive().default(1),
    INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
    INDEXER_PAGE_LIMIT: z.coerce.number().int().min(1).max(10000).default(200),
    INDEXER_MAX_PAGE_BYTES: z.coerce.number().int().positive().default(16 * 1024 * 1024),
    INDEXER_MAX_PAGES_PER_TICK: z.coerce.number().int().min(1).max(1000).default(50),
    INDEXER_START_LEDGER: optionalPositiveInt,
    INDEXER_ON_RETENTION_GAP: z.enum(['halt', 'skip']).default('halt'),
    INDEXER_MAX_GAP_RESUME_ATTEMPTS: z.coerce.number().int().min(1).default(5),
    INDEXER_MAX_BACKOFF_MS: z.coerce.number().int().positive().default(60000),
    INDEXER_RPC_VERSION_POLICY: z.enum(['warn', 'refuse']).default('warn'),
    INDEXER_STALE_AFTER_MS: z.coerce.number().int().positive().default(120000),
    INDEXER_HTTP_PORT: z.coerce.number().int().positive().max(65535).default(3001),
    INDEXER_TICK_WINDOW_MULTIPLIER: z.coerce.number().int().min(1).default(3),
    DB_MAX_CONNECTIONS: z.coerce.number().int().positive().default(10),
    DB_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    DATABASE_READ_URL: z
      .union([
        z.literal('').transform(() => undefined),
        z.string().url('DATABASE_READ_URL must be a valid URL'),
      ])
      .optional(),
    DB_REPLICA_MAX_LAG_MS: z.coerce.number().int().positive().default(5000),
    UPLOAD_DAILY_BYTES_QUOTA: optionalPositiveInt,
    UPLOAD_DAILY_FILE_QUOTA: optionalPositiveInt,
    UPLOAD_IP_HASH_SALT: z.union([z.literal('').transform(() => undefined), z.string().min(1)]).optional(),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    SHUTDOWN_FORCE_CLOSE_MS: z.coerce.number().int().positive().default(8000),
    HEALTHCHECK_DATABASE_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
    PORTFOLIO_TRANSFERS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((value) => value === 'true' || value === '1'),
    CURSOR_SECRET: z
      .union([z.literal('').transform(() => undefined), z.string().min(16)])
      .optional(),
    CURSOR_SECRET_PREVIOUS: z
      .union([z.literal('').transform(() => undefined), z.string().min(16)])
      .optional(),
    AUTH_SIGNING_KEY: z
      .union([z.literal('').transform(() => undefined), z.string().min(32)])
      .optional(),
    AUTH_SIGNING_KEY_FILE: z
      .union([z.literal('').transform(() => undefined), z.string().min(1)])
      .optional(),
    AUTH_CHALLENGE_TTL_SECONDS: z.coerce.number().int().positive().max(3600).default(300),
    AUTH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().max(86400).default(3600),
    AUTH_ANONYMOUS_UPLOADS: z
      .enum(['true', 'false', '1', '0'])
      .default('true')
      .transform((value) => value === 'true' || value === '1'),

    HTTP_RPC_CONNECTIONS: z.coerce.number().int().positive().default(16),
    HTTP_RPC_PIPELINING: z.coerce.number().int().min(1).default(1),
    HTTP_RPC_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
    HTTP_RPC_HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
    HTTP_RPC_BODY_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    HTTP_KUBO_CONNECTIONS: z.coerce.number().int().positive().default(8),
    HTTP_KUBO_PIPELINING: z.coerce.number().int().min(1).default(1),
    HTTP_KUBO_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
    HTTP_KUBO_HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    HTTP_KUBO_BODY_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),
    HTTP_WEBHOOK_CONNECTIONS: z.coerce.number().int().positive().default(32),
    HTTP_WEBHOOK_PIPELINING: z.coerce.number().int().min(1).default(1),
    HTTP_WEBHOOK_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    HTTP_WEBHOOK_HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    HTTP_WEBHOOK_BODY_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    HTTP_WEBHOOK_MAX_CONNECTIONS_PER_HOST: z.coerce.number().int().positive().default(4),
  })
  .superRefine((env, ctx) => {
    if (!env.FOLDER_CONTRACT_ID && env.FOLDER_CONTRACT_IDS.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['FOLDER_CONTRACT_ID'],
        message: `FOLDER_CONTRACT_ID is required (testnet: ${TESTNET_CONTRACT_ID})`,
      });
    }
    if (env.STELLAR_RPC_URLS) {
      const urls = env.STELLAR_RPC_URLS.split(',').map((url) => url.trim());
      if (
        urls.some((url) => {
          try {
            new URL(url);
            return false;
          } catch {
            return true;
          }
        })
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['STELLAR_RPC_URLS'],
          message: 'STELLAR_RPC_URLS must be a comma-separated list of URLs',
        });
      }
    }
    const corsOrigin = env.CORS_ORIGIN;
    if (env.NODE_ENV === 'production' && !(corsOrigin !== undefined && corsOrigin.trim() !== '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ORIGIN'],
        message: 'CORS_ORIGIN is required in production (comma-separated origins, or * to allow all)',
      });
    }

    if (env.NODE_ENV === 'production' && !env.CONTENT_ORIGIN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CONTENT_ORIGIN'],
        message:
          'CONTENT_ORIGIN is required in production (isolated origin that serves /ipfs content)',
      });
    }

    if (env.NODE_ENV === 'production' && !env.STELLAR_NETWORK) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['STELLAR_NETWORK'],
        message: `STELLAR_NETWORK is required in production (one of: ${STELLAR_NETWORKS.join(', ')})`,
      });
    }

    const network = env.STELLAR_NETWORK ?? DEFAULT_STELLAR_NETWORK;
    const profile = networkProfiles[network];

    if (env.STELLAR_NETWORK_PASSPHRASE) {
      const owner = networkForPassphrase(env.STELLAR_NETWORK_PASSPHRASE);
      if (owner !== network) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['STELLAR_NETWORK_PASSPHRASE'],
          message:
            owner === undefined
              ? `STELLAR_NETWORK_PASSPHRASE does not match any known network profile (STELLAR_NETWORK=${network} expects "${profile.passphrase}")`
              : `STELLAR_NETWORK_PASSPHRASE belongs to the "${owner}" profile but STELLAR_NETWORK=${network}`,
        });
      }
    }

    if (env.STELLAR_RPC_URL) {
      const owner = networkForRpcUrl(env.STELLAR_RPC_URL);
      if (owner !== undefined && owner !== network) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['STELLAR_RPC_URL'],
          message: `STELLAR_RPC_URL belongs to the "${owner}" profile but STELLAR_NETWORK=${network}`,
        });
      }
    }

    if (env.FOLDER_CONTRACT_ID) {
      const owner = networkForContractId(env.FOLDER_CONTRACT_ID);
      if (owner !== undefined && owner !== network) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FOLDER_CONTRACT_ID'],
          message: `FOLDER_CONTRACT_ID belongs to the "${owner}" profile but STELLAR_NETWORK=${network}`,
        });
      }
    }
  });

export interface EnvVarMetadata extends EnvVarMeta {
  name: string;
}

/** Complete schema-derived list used by the configuration doc generator. */
const envShape = envSchema._def.schema.shape;
const metadataByName = envVarMeta as Record<string, EnvVarMeta>;
export const envSchemaMetadata: EnvVarMetadata[] = Object.keys(envShape).map((name) => ({
  name,
  description: metadataByName[name]?.description ?? `${name} configuration value.`,
  ...metadataByName[name],
}));

export type AppEnv = z.infer<typeof envSchema> & {
  /** Resolved network profile name (STELLAR_NETWORK or the default). */
  STELLAR_NETWORK: StellarNetwork;
  /** Resolved RPC URL (override or profile default). */
  STELLAR_RPC_URL: string;
  /** Resolved network passphrase (override or profile default). */
  STELLAR_NETWORK_PASSPHRASE: string;
  /** Resolved Folder contract id (override or profile default). */
  FOLDER_CONTRACT_ID: string;
};
export type Env = AppEnv;

/** Upload abuse-control settings; `null` when quotas are disabled. */
export interface UploadQuotaConfig {
  dailyBytesQuota: number | null;
  dailyFileQuota: number | null;
  ipHashSalt: string | null;
}

export function getUploadQuotaConfig(env: AppEnv = getEnv()): UploadQuotaConfig {
  return {
    dailyBytesQuota: env.UPLOAD_DAILY_BYTES_QUOTA ?? null,
    dailyFileQuota: env.UPLOAD_DAILY_FILE_QUOTA ?? null,
    ipHashSalt: env.UPLOAD_IP_HASH_SALT ?? null,
  };
}

/** Connection string for the internet-facing API process (falls back to DATABASE_URL). */
export function getApiDatabaseUrl(env: AppEnv): string {
  return env.API_DATABASE_URL ?? env.DATABASE_URL;
}

/** Connection string for the indexer process (falls back to DATABASE_URL). */
export function getIndexerDatabaseUrl(env: AppEnv): string {
  return env.INDEXER_DATABASE_URL ?? env.DATABASE_URL;
}

/**
 * Connection string for session-required connections (LISTEN, migrations,
 * session-level advisory locks). These must never go through a transaction-
 * mode pooler. Falls back to DATABASE_URL when no direct URL is configured.
 * See docs/database-connections.md.
 */
export function getDirectDatabaseUrl(env: Pick<AppEnv, 'DATABASE_URL' | 'DATABASE_DIRECT_URL'>): string {
  return env.DATABASE_DIRECT_URL ?? env.DATABASE_URL;
}

/** Split a comma-separated endpoint list, dropping blanks and duplicates. */
export function parseRpcUrls(value: string | undefined): string[] {
  if (!value) return [];
  const urls = value
    .split(',')
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  return [...new Set(urls)];
}

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding']);

export type RpcHeadersResult = { ok: true; headers: Record<string, string> } | { ok: false; error: string };

/**
 * Parse a JSON object of RPC headers. Error messages never include header
 * values, so a malformed config cannot leak an API key into logs.
 */
export function parseRpcHeaders(raw: string): RpcHeadersResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'must be a JSON object of header name/value pairs' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'must be a JSON object of header name/value pairs' };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!HEADER_NAME_RE.test(name)) {
      return { ok: false, error: `contains an invalid header name: ${JSON.stringify(name)}` };
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      return { ok: false, error: `must not set the ${name} header` };
    }
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, error: `header ${name} must have a non-empty string value` };
    }
    if (/[\r\n]/.test(value)) {
      return { ok: false, error: `header ${name} must not contain line breaks` };
    }
    headers[name] = value;
  }
  return { ok: true, headers };
}

/** All configured RPC endpoints, primary first. */
export function rpcUrls(env: Pick<AppEnv, 'STELLAR_RPC_URL' | 'STELLAR_RPC_URLS'>): string[] {
  const urls = parseRpcUrls(env.STELLAR_RPC_URLS);
  if (urls.length > 0) return urls;
  return env.STELLAR_RPC_URL ? [env.STELLAR_RPC_URL] : [];
}

/** Express `trust proxy` setting derived from TRUST_PROXY. */
export type TrustProxy = AppEnv['TRUST_PROXY'];

/** Warn (once) when production runs without TRUST_PROXY, so client IPs may be wrong. */
export function warnIfTrustProxyUnset(env: Pick<AppEnv, 'NODE_ENV' | 'TRUST_PROXY'>): void {
  if (env.NODE_ENV === 'production' && env.TRUST_PROXY === false) {
    process.emitWarning(
      'TRUST_PROXY is unset in production; req.ip will be the load balancer address. Set TRUST_PROXY to the hop count or trusted CIDRs.',
      'ConfigurationWarning'
    );
  }
}

let cachedEnv: AppEnv | null = null;

/**
 * Resolve the headers sent with every RPC request: STELLAR_RPC_HEADERS merged
 * with the JSON file at STELLAR_RPC_HEADERS_FILE (file wins). Throws without
 * echoing header values when the configuration is invalid.
 */
export function rpcHeaders(
  env: Pick<AppEnv, 'STELLAR_RPC_HEADERS' | 'STELLAR_RPC_HEADERS_FILE'>,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8')
): Record<string, string> {
  const headers: Record<string, string> = {};
  const sources: Array<[string, string | undefined]> = [
    ['STELLAR_RPC_HEADERS', env.STELLAR_RPC_HEADERS],
    ['STELLAR_RPC_HEADERS_FILE', env.STELLAR_RPC_HEADERS_FILE],
  ];
  for (const [key, raw] of sources) {
    if (raw === undefined || raw.trim() === '') continue;
    let content = raw;
    if (key === 'STELLAR_RPC_HEADERS_FILE') {
      try {
        content = readFile(raw.trim());
      } catch {
        throw new Error(
          `Invalid environment configuration: ${key} could not be read. See docs/configuration.md`
        );
      }
    }
    const result = parseRpcHeaders(content);
    if (!result.ok) {
      throw new Error(`Invalid environment configuration: ${key} ${result.error}. See docs/configuration.md`);
    }
    Object.assign(headers, result.headers);
  }
  return headers;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const normalized = { ...source };
  const aliases: Record<string, string> = {
    RPC_URL: 'STELLAR_RPC_URL',
    RPC_TIMEOUT_MS: 'STELLAR_RPC_TIMEOUT_MS',
    IPFS_URL: 'IPFS_API_URL',
    KUBO_URL: 'IPFS_API_URL',
    IPFS_API: 'IPFS_API_URL',
    DB_POOL_MAX: 'DB_MAX_CONNECTIONS',
    POSTGRES_URL: 'DATABASE_URL',
  };
  const warned = warnedAliases;
  for (const [alias, canonical] of Object.entries(aliases)) {
    if (normalized[canonical] === undefined && normalized[alias] !== undefined)
      normalized[canonical] = normalized[alias];
    if (normalized[alias] !== undefined && !warned.has(alias)) {
      process.emitWarning(
        `Environment variable ${alias} is deprecated; use ${canonical}.`,
        'DeprecationWarning'
      );
      warned.add(alias);
    }
  }
  if (normalized['DATABASE_URL'] === undefined && normalized['DB_HOST'] && normalized['DB_NAME']) {
    const user = encodeURIComponent(normalized['DB_USER'] ?? 'postgres');
    const password = encodeURIComponent(normalized['DB_PASSWORD'] ?? '');
    const auth = password ? `${user}:${password}` : user;
    normalized['DATABASE_URL'] =
      `postgresql://${auth}@${normalized['DB_HOST']}:${normalized['DB_PORT'] ?? '5432'}/${normalized['DB_NAME']}`;
  }
  for (const alias of ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) {
    if (normalized[alias] !== undefined && !warned.has(alias)) {
      process.emitWarning(
        `Environment variable ${alias} is deprecated; use DATABASE_URL.`,
        'DeprecationWarning'
      );
      warned.add(alias);
    }
  }
  const { env, issues } = resolveSecretFiles(normalized);
  const parsed = envSchema.safeParse(env);

  const formatIssue = (issue: z.ZodIssue): string => {
    const field = issue.path.join('.');
    const message = isSecretField(issue.path) ? REDACTED : issue.message;
    return `${field}: ${message}`;
  };

  if (issues.length > 0) {
    const details = issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid environment configuration: ${details.join('; ')}. See docs/configuration.md`);
  }
  if (!parsed.success) {
    const details = parsed.error.errors.map(formatIssue);
    throw new Error(`Invalid environment configuration: ${details.join('; ')}. See docs/configuration.md`);
  }

  const headerResult = rpcHeaders(parsed.data);
  void headerResult;

  const network = parsed.data.STELLAR_NETWORK ?? DEFAULT_STELLAR_NETWORK;
  const profile = networkProfiles[network];

  return {
    ...parsed.data,
    STELLAR_NETWORK: network,
    STELLAR_RPC_URL: parsed.data.STELLAR_RPC_URL ?? profile.rpcUrl,
    STELLAR_NETWORK_PASSPHRASE: parsed.data.STELLAR_NETWORK_PASSPHRASE ?? profile.passphrase,
    FOLDER_CONTRACT_ID: parsed.data.FOLDER_CONTRACT_ID ?? profile.contractId,
  };
}

/** Raw environment access for the composition root only. */
export function getProcessEnv(): NodeJS.ProcessEnv {
  return process.env;
}

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = loadEnv();
  }

  return cachedEnv;
}

export function resetEnvCacheForTests(): void {
  cachedEnv = null;
}

/**
 * Returns the configured log level without requiring full env validation.
 *
 * The logger may be used before `loadEnv()` runs (e.g. while reporting config
 * errors), so this reads `process.env.LOG_LEVEL` directly and falls back to the
 * schema default when the value is missing or invalid.
 */
export function getLogLevel(source: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = source['LOG_LEVEL']?.trim().toLowerCase();
  if (raw && (LOG_LEVELS as readonly string[]).includes(raw)) {
    return raw as LogLevel;
  }
  return 'info';
}
