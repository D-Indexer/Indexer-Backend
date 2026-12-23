import { readFileSync } from 'fs';
import { StrKey } from '@stellar/stellar-base';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { REDACTED, isSecretField, resolveSecretFiles } from './secrets';
import {
  NetworkProfile,
  STELLAR_NETWORKS,
  StellarNetwork,
  networkProfiles,
} from './networkProfiles';

const optionalPositiveInt = z
  .union([z.literal('').transform((): undefined => undefined), z.coerce.number().int().positive()])
  .optional();

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Deployed Folder contract on Stellar testnet (Indexer-Contract deployments/testnet.json). */
export const TESTNET_CONTRACT_ID = networkProfiles.testnet.contractId;
export const TESTNET_RPC_URL = networkProfiles.testnet.rpcUrl;
export const TESTNET_PASSPHRASE = networkProfiles.testnet.passphrase;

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

export const envVarMeta: Record<string, EnvVarMeta> = {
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
    description:
      'Comma-separated list of allowed CORS origins, or * to allow all. Required in production.',
    example: 'https://app.example.com',
  },
  REQUEST_BODY_LIMIT: {
    description: 'Maximum accepted request body size (express body-parser syntax).',
    default: '1mb',
    example: '1mb',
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
  STELLAR_NETWORK: {
    description: 'Named network profile (testnet, mainnet, futurenet, local). Required in production.',
    example: 'testnet',
  },
  STELLAR_RPC_URLS: {
    description: 'Comma-separated list of Soroban RPC endpoints to try in order. Overrides STELLAR_RPC_URL.',
    example: TESTNET_RPC_URL,
  },
  STELLAR_RPC_HEADERS: {
    description: 'JSON object of extra headers sent with every Stellar RPC request (e.g. an API key).',
    secret: true,
    example: '{"Authorization":"Bearer ..."}',
  },
  STELLAR_RPC_HEADERS_FILE: {
    description: 'Path to a file containing the STELLAR_RPC_HEADERS JSON (wins over STELLAR_RPC_HEADERS).',
    example: '/run/secrets/rpc_headers',
  },
  API_DATABASE_URL: {
    description: 'Database connection string for the API process. Falls back to DATABASE_URL.',
    secret: true,
    example: 'postgres://postgres:postgres@localhost:5432/folder',
  },
  INDEXER_DATABASE_URL: {
    description: 'Database connection string for the indexer process. Falls back to DATABASE_URL.',
    secret: true,
    example: 'postgres://postgres:postgres@localhost:5432/folder',
  },
  API_NETWORK_DEFAULT: {
    description: 'Default network passphrase advertised by the API when a request does not specify one.',
    example: TESTNET_PASSPHRASE,
  },
  TRUST_PROXY: {
    description:
      "Express 'trust proxy' setting: a hop count, comma-separated trusted CIDRs, 'true' or 'false'. " +
      'Required in production behind a load balancer so req.ip is correct.',
    example: '1',
  },
  ERROR_TRACKING_DSN: {
    description: 'DSN for the error-tracking integration. Unset disables error reporting.',
    secret: true,
    example: 'https://examplePublicKey@o0.ingest.example.com/0',
  },
  CACHE_MAX_SIZE: {
    description: 'Maximum number of entries kept in the in-process cache.',
    default: '1000',
    example: '1000',
  },
  CACHE_DEFAULT_TTL_MS: {
    description: 'Default time-to-live in milliseconds for in-process cache entries.',
    default: '30000',
    example: '30000',
  },
  FEDERATION_DOMAIN: {
    description: 'Domain name advertised in stellar.toml federation responses.',
    default: 'folder',
    example: 'folder.example.com',
  },
  STREAM_MAX_CONNECTIONS_PER_IP: {
    description: 'Maximum concurrent SSE (/stream) connections allowed per client IP.',
    default: '5',
    example: '5',
  },
  UPLOAD_MAX_CONCURRENT: {
    description: 'Maximum number of concurrent upload requests processed at once. Unset disables the limit.',
    example: '10',
  },
  DB_HOST: {
    description: 'Deprecated alias: Postgres host, combined with DB_PORT/DB_USER/DB_PASSWORD/DB_NAME into DATABASE_URL. Prefer DATABASE_URL directly.',
    example: 'localhost',
  },
  DB_PORT: {
    description: 'Deprecated alias: Postgres port. See DB_HOST.',
    example: '5432',
  },
  DB_USER: {
    description: 'Deprecated alias: Postgres user. See DB_HOST.',
    example: 'postgres',
  },
  DB_PASSWORD: {
    description: 'Deprecated alias: Postgres password. See DB_HOST.',
    secret: true,
    example: 'postgres',
  },
  DB_NAME: {
    description: 'Deprecated alias: Postgres database name. See DB_HOST.',
    example: 'folder',
  },
  DB_POOL_MAX: {
    description: 'Deprecated alias for DB_MAX_CONNECTIONS.',
    example: '10',
  },
  RPC_URL: {
    description: 'Deprecated alias for STELLAR_RPC_URL.',
    example: TESTNET_RPC_URL,
  },
  RPC_TIMEOUT_MS: {
    description: 'Deprecated alias for STELLAR_RPC_TIMEOUT_MS.',
    example: '10000',
  },
  IPFS_URL: {
    description: 'Deprecated alias for IPFS_API_URL.',
    example: 'http://localhost:5001',
  },
  KUBO_URL: {
    description: 'Deprecated alias for IPFS_API_URL.',
    example: 'http://localhost:5001',
  },
  IPFS_API: {
    description: 'Deprecated alias for IPFS_API_URL.',
    example: 'http://localhost:5001',
  },
  IPFS_API_URL_LEGACY: {
    description: 'Deprecated, unused alias kept for backward compatibility. Prefer IPFS_API_URL.',
    example: 'http://localhost:5001',
  },
};

/** `envVarMeta` entry plus its variable name; shape expected by `scripts/gen-config-docs.ts`. */
export type EnvVarMetadata = EnvVarMeta & { name: string };

/** `envVarMeta`, flattened to an array with `name` attached, for the docs/`.env.example` generator. */
export const envSchemaMetadata: EnvVarMetadata[] = Object.entries(envVarMeta).map(([name, meta]) => ({
  name,
  ...meta,
}));

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development')
      .describe(envVarMeta.NODE_ENV.description),
    PORT: z.coerce
      .number()
      .int()
      .positive()
      .max(65535)
      .default(3000)
      .describe(envVarMeta.PORT.description),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      .describe(envVarMeta.DATABASE_URL.description),
    DATABASE_DIRECT_URL: z
      .union([
        z.literal('').transform(() => undefined),
        z.string().regex(/^postgres(ql)?:\/\//, 'DATABASE_DIRECT_URL must be a postgres:// URL'),
      ])
      .optional()
      .describe(envVarMeta.DATABASE_DIRECT_URL.description),
    STELLAR_RPC_URL: z
      .union([z.literal('').transform(() => undefined), z.string().url('STELLAR_RPC_URL must be a valid URL')])
      .optional()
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
      .string()
      .refine(
        (value) => StrKey.isValidContract(value),
        'FOLDER_CONTRACT_ID must be a contract address (C..., 56 characters)'
      )
      .optional(),
    IPFS_API_URL: z.string().url('IPFS_API_URL must be a valid URL'),
    IPFS_API_AUTH: z.string().min(1).optional(),
    IPFS_GATEWAY: z.string().url('IPFS_GATEWAY must be a valid URL'),
    IPFS_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
    CORS_ORIGIN: z
      .string()
      .optional()
      .transform((value) => value),
    REQUEST_BODY_LIMIT: z.string().default('1mb'),
    INDEXER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5000),
    INDEXER_PAGE_LIMIT: z.coerce.number().int().min(1).max(10000).default(200),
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
      .union([z.literal('').transform(() => undefined), z.string().url('DATABASE_READ_URL must be a valid URL')])
      .optional(),
    DB_REPLICA_MAX_LAG_MS: z.coerce.number().int().positive().default(5000),
    UPLOAD_DAILY_BYTES_QUOTA: optionalPositiveInt,
    UPLOAD_DAILY_FILE_QUOTA: optionalPositiveInt,
    UPLOAD_IP_HASH_SALT: z
      .union([z.literal('').transform(() => undefined), z.string().min(1)])
      .optional(),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    SHUTDOWN_FORCE_CLOSE_MS: z.coerce.number().int().positive().default(8000),
    HEALTHCHECK_DATABASE_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
    PORTFOLIO_TRANSFERS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .default('false')
      .transform((value) => value === 'true' || value === '1'),

    // --- Added by #329: every variable the code reads must be declared here. ---

    STELLAR_NETWORK: z.enum(STELLAR_NETWORKS).optional(),
    STELLAR_RPC_URLS: z.string().optional(),
    STELLAR_RPC_HEADERS: z.string().optional(),
    STELLAR_RPC_HEADERS_FILE: z.string().optional(),
    API_DATABASE_URL: z
      .union([z.literal('').transform(() => undefined), z.string().min(1)])
      .optional(),
    INDEXER_DATABASE_URL: z
      .union([z.literal('').transform(() => undefined), z.string().min(1)])
      .optional(),
    API_NETWORK_DEFAULT: z.string().optional(),
    TRUST_PROXY: z
      .union([z.literal('').transform(() => undefined), z.string()])
      .optional()
      .transform((value) => {
        if (value === undefined) return false as boolean | number | string[];
        if (/^\d+$/.test(value)) return Number(value);
        if (value === 'true') return true;
        if (value === 'false') return false;
        return value.split(',').map((entry) => entry.trim()).filter(Boolean);
      }),
    ERROR_TRACKING_DSN: z
      .union([z.literal('').transform(() => undefined), z.string().url('ERROR_TRACKING_DSN must be a valid URL')])
      .optional(),
    CACHE_MAX_SIZE: z.coerce.number().int().positive().default(1000),
    CACHE_DEFAULT_TTL_MS: z.coerce.number().int().positive().default(30_000),
    FEDERATION_DOMAIN: z.string().min(1).default('folder'),
    STREAM_MAX_CONNECTIONS_PER_IP: z.coerce.number().int().positive().default(5),
    UPLOAD_MAX_CONCURRENT: optionalPositiveInt,

    // Deprecated aliases: still read, but logged once and mapped onto their
    // canonical name in loadEnv(). Remove once nothing sets them anymore.
    DB_HOST: z.string().optional(),
    DB_PORT: z.string().optional(),
    DB_USER: z.string().optional(),
    DB_PASSWORD: z.string().optional(),
    DB_NAME: z.string().optional(),
    DB_POOL_MAX: z.string().optional(),
    RPC_URL: z.string().optional(),
    RPC_TIMEOUT_MS: z.string().optional(),
    IPFS_URL: z.string().optional(),
    KUBO_URL: z.string().optional(),
    IPFS_API: z.string().optional(),
    IPFS_API_URL_LEGACY: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    const corsOrigin = env.CORS_ORIGIN;
    if (env.NODE_ENV === 'production' && !(corsOrigin !== undefined && corsOrigin.trim() !== '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ORIGIN'],
        message: 'CORS_ORIGIN is required in production (comma-separated origins, or * to allow all)',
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
export function getDirectDatabaseUrl(
  env: Pick<AppEnv, 'DATABASE_URL' | 'DATABASE_DIRECT_URL'>
): string {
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
    logger.warn(
      'TRUST_PROXY is unset in production; req.ip will be the load balancer address. Set TRUST_PROXY to the hop count or trusted CIDRs.'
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
        throw new Error(`Invalid environment configuration: ${key} could not be read. See docs/configuration.md`);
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

const loggedAliases = new Set<string>();

function warnAliasOnce(legacyKey: string, canonicalKey: string): void {
  if (loggedAliases.has(legacyKey)) return;
  loggedAliases.add(legacyKey);
  logger.warn(`${legacyKey} is deprecated; use ${canonicalKey} instead. See docs/configuration.md`);
}

/** Resets the "logged once" state between tests. */
export function resetAliasWarningsForTests(): void {
  loggedAliases.clear();
}

/**
 * Maps every deprecated alias (issue #329) onto its canonical variable,
 * before validation, so the schema only ever has to understand canonical
 * names. Each alias is applied only when the canonical variable is unset,
 * and logs a warning exactly once per process.
 */
function applyDeprecatedAliases(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source };

  if (!env.DATABASE_URL && env.DB_HOST) {
    warnAliasOnce('DB_HOST', 'DATABASE_URL');
    const host = env.DB_HOST;
    const port = env.DB_PORT ?? '5432';
    const user = env.DB_USER ?? 'postgres';
    const password = env.DB_PASSWORD ?? '';
    const name = env.DB_NAME ?? 'postgres';
    const auth = password
      ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}`
      : encodeURIComponent(user);
    env.DATABASE_URL = `postgresql://${auth}@${host}:${port}/${name}`;
  }
  if (!env.DB_MAX_CONNECTIONS && env.DB_POOL_MAX) {
    warnAliasOnce('DB_POOL_MAX', 'DB_MAX_CONNECTIONS');
    env.DB_MAX_CONNECTIONS = env.DB_POOL_MAX;
  }

  if (!env.STELLAR_RPC_URL && env.RPC_URL) {
    warnAliasOnce('RPC_URL', 'STELLAR_RPC_URL');
    env.STELLAR_RPC_URL = env.RPC_URL;
  }
  if (!env.STELLAR_RPC_TIMEOUT_MS && env.RPC_TIMEOUT_MS) {
    warnAliasOnce('RPC_TIMEOUT_MS', 'STELLAR_RPC_TIMEOUT_MS');
    env.STELLAR_RPC_TIMEOUT_MS = env.RPC_TIMEOUT_MS;
  }

  if (!env.IPFS_API_URL) {
    const aliasKey = env.IPFS_URL ? 'IPFS_URL' : env.KUBO_URL ? 'KUBO_URL' : env.IPFS_API ? 'IPFS_API' : undefined;
    if (aliasKey) {
      warnAliasOnce(aliasKey, 'IPFS_API_URL');
      env.IPFS_API_URL = env[aliasKey];
    }
  }

  return env;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const { env: secretResolvedEnv, issues } = resolveSecretFiles(source);
  const env = applyDeprecatedAliases(secretResolvedEnv);
  const parsed = envSchema.safeParse(env);

  const formatIssue = (issue: z.ZodIssue): string => {
    const field = issue.path.join('.');
    const message = isSecretField(issue.path) ? REDACTED : issue.message;
    return `${field}: ${message}`;
  };

  const details = [
    ...issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    ...(parsed.success ? [] : parsed.error.errors.map(formatIssue)),
  ];

  if (!parsed.success || details.length > 0) {
    throw new Error(`Invalid environment configuration: ${details.join('; ')}. See docs/configuration.md`);
  }

  const data = parsed.data;
  const network = data.STELLAR_NETWORK ?? DEFAULT_STELLAR_NETWORK;
  const profile = networkProfiles[network];

  return {
    ...data,
    STELLAR_NETWORK: network,
    STELLAR_RPC_URL: data.STELLAR_RPC_URL ?? profile.rpcUrl,
    STELLAR_NETWORK_PASSPHRASE: data.STELLAR_NETWORK_PASSPHRASE ?? profile.passphrase,
    FOLDER_CONTRACT_ID: data.FOLDER_CONTRACT_ID ?? profile.contractId,
  };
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
  const raw = source.LOG_LEVEL?.trim().toLowerCase();
  if (raw && (LOG_LEVELS as readonly string[]).includes(raw)) {
    return raw as LogLevel;
  }
  return 'info';
}
