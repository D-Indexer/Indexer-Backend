/**
 * Minimal Soroban RPC JSON-RPC client for the two methods the indexer needs.
 *
 * We call the RPC directly instead of `SorobanRpc.Server#getEvents` because the
 * SDK's parsed response replaces `contractId` and `topic` with objects, and we
 * want the raw base64 XDR to store alongside each event.
 */

import { Contract, xdr } from '@stellar/stellar-base';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { limiterFor, parseRetryAfter, RateLimiter } from './rateLimiter';

/**
 * Event exactly as returned by the RPC `getEvents` method.
 *
 * Pre-CAP-67 (RPC <= 22) responses carry `txHash` and no operation indices.
 * CAP-67 / Protocol 23 (RPC 23+) responses add `txIndex`, `opIndex` and
 * `operationIndex` and may omit `txHash`. Both shapes are accepted here; the
 * indexer keys off the RPC version reported by `getVersionInfo`.
 */
export type RawEvent = {
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  id: string;
  /** Present on pre-CAP-67 responses; optional on Protocol 23+ responses. */
  txHash?: string;
  /** Index of the transaction within its ledger (Protocol 23+). */
  txIndex?: number;
  /** Index of the operation within its transaction (Protocol 23+). */
  opIndex?: number;
  /** Alias of `opIndex` used by some RPC builds (Protocol 23+). */
  operationIndex?: number;
  topic: string[];
  value: string;
  /** Only returned by older RPC versions. */
  inSuccessfulContractCall?: boolean;
};

/**
 * Why an event must not reach the handlers, or null when it may. Diagnostic and
 * system events, and events of failed calls, describe state the chain rolled back.
 */
export function ignoreReason(
  event: Pick<RawEvent, 'type' | 'inSuccessfulContractCall'>
): 'non_contract_event' | 'failed_contract_call' | null {
  if (event.type !== 'contract') return 'non_contract_event';
  if (event.inSuccessfulContractCall === false) return 'failed_contract_call';
  return null;
}

export type GetEventsResult = {
  events: RawEvent[];
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
};

export type GetEventsParams = {
  contractId?: string;
  contractIds?: string[];
  limit: number;
  /** Inclusive upper bound; only supported by RPCs that accept ranged scans. */
  endLedger?: number;
  /** Abort with ResponseTooLargeError once the response body exceeds this many bytes. */
  maxBytes?: number;
} & ({ startLedger: number; cursor?: never } | { cursor: string; startLedger?: never });

export type HealthResult = {
  status: string;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow?: number;
};

/** A single ledger entry as returned by the RPC `getLedgerEntries` method. */
export type RawLedgerEntry = {
  /** Base64-encoded `LedgerKey` XDR, echoed back by the RPC. */
  key: string;
  /** Base64-encoded `LedgerEntryData` XDR. */
  xdr: string;
  /** Ledger sequence at which the entry expires (0 for non-TTL entries). */
  liveUntilLedgerSeq?: number;
  lastModifiedLedgerSeq?: number;
  /** Present when the entry has been archived/evicted and only its TTL remains. */
  ext?: unknown;
};

export type GetLedgerEntriesResult = {
  entries: RawLedgerEntry[];
  latestLedger: number;
};

export type GetLedgerEntriesParams = {
  /** Base64-encoded `LedgerKey` XDR values to look up. */
  keys: string[];
};

/** Result of the RPC `getVersionInfo` method. */
export type VersionInfo = {
  version: string;
  commitHash?: string;
  buildTimestamp?: string;
  captiveCoreVersion?: string;
  protocolVersion?: number;
};

/** Result of the RPC `getNetwork` method. */
export type NetworkResult = {
  passphrase: string;
  protocolVersion?: number;
  friendbotUrl?: string;
};

/** Result of the RPC `getTransaction` method, trimmed to the fields the indexer uses. */
export type GetTransactionResult = {
  status: string;
  ledger?: number;
  /** Base64 `TransactionEnvelope` XDR (fee-bump envelopes included). */
  envelopeXdr?: string;
  resultXdr?: string;
  resultMetaXdr?: string;
};

/** The parts of a contract instance entry the indexer watches for upgrades. */
export type ContractInstance = {
  /** Hex WASM hash, or null when the instance is missing or not backed by WASM. */
  wasmHash: string | null;
  lastModifiedLedger: number | null;
};

export interface EventSource {
  getEvents(params: GetEventsParams, signal?: AbortSignal): Promise<GetEventsResult>;
  getHealth(signal?: AbortSignal): Promise<HealthResult>;
  getNetwork(signal?: AbortSignal): Promise<NetworkResult>;
  getLedgerEntries(params: GetLedgerEntriesParams, signal?: AbortSignal): Promise<GetLedgerEntriesResult>;
  /** Fetch a contract's WASM hash. Optional so event-only sources stay valid. */
  getContractInstance?(contractId: string, signal?: AbortSignal): Promise<ContractInstance>;
  getVersionInfo?(): Promise<VersionInfo>;
  /** Fetch a transaction by hash. Optional so event-only sources stay valid. */
  getTransaction?(hash: string): Promise<GetTransactionResult>;
  /** Redacted URL of the endpoint currently serving requests, when known. */
  readonly activeEndpoint?: string;
}

/** Thrown when a call is cancelled through its AbortSignal (e.g. indexer shutdown). */
export class RpcAbortError extends Error {
  constructor(message = 'RPC call aborted') {
    super(message);
    this.name = 'RpcAbortError';
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof RpcAbortError || (err as { name?: unknown })?.name === 'AbortError';
}

/** Reject as soon as `signal` aborts, so retry sleeps and fetches stop promptly. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new RpcAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new RpcAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly retryable = false
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** The requested ledger/cursor is outside the RPC's retained ledger range. */
export class LedgerRangeError extends RpcError {
  constructor(
    message: string,
    readonly oldestLedger: number,
    readonly latestLedger: number
  ) {
    super(message, -32600, false);
    this.name = 'LedgerRangeError';
  }
}

const rawEventSchema = z
  .object({
    type: z.string(),
    ledger: z.number().int(),
    ledgerClosedAt: z.string(),
    contractId: z.string(),
    id: z.string(),
    txHash: z.string(),
    topic: z.array(z.string()),
    value: z.string(),
  })
  .passthrough();

const getEventsResultSchema = z
  .object({
    events: z.array(rawEventSchema),
    cursor: z.string(),
    latestLedger: z.number().int(),
    oldestLedger: z.number().int(),
  })
  .passthrough();

/** Validate an RPC result; a shape we don't understand must not reach the database. */
function parseRpcResult<T>(method: string, schema: z.ZodType<T>, result: unknown): T {
  const parsed = schema.safeParse(result);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'unknown shape';
  throw new RpcError(`${method}: unexpected response (${where})`, undefined, false);
}

const RANGE_RE = /ledger range:\s*(\d+)\s*-\s*(\d+)/;

/**
 * Soroban RPC versions whose `getEvents` shape this client is tested against.
 * See docs/architecture.md#soroban-rpc-compatibility.
 */
export const SUPPORTED_RPC_VERSION_RANGE = { min: '21.0.0', max: '23.99.99' } as const;

/**
 * First RPC major version whose `getEvents` response uses the CAP-67 /
 * Protocol 23 event shape (`txIndex`, `opIndex`, `operationIndex`).
 */
export const CAP67_RPC_MAJOR_VERSION = 23;

/** True when the RPC version reports the CAP-67 (Protocol 23) event shape. */
export function usesCap67EventShape(version: string): boolean {
  const parsed = parseVersion(version);
  return parsed !== null && parsed[0] >= CAP67_RPC_MAJOR_VERSION;
}

export type RpcVersionPolicy = 'warn' | 'refuse';

export type RpcVersionCheck = {
  version: string;
  supported: boolean;
  policy: RpcVersionPolicy;
};

function parseVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** True when `version` falls inside `SUPPORTED_RPC_VERSION_RANGE` (inclusive). */
export function isSupportedRpcVersion(version: string): boolean {
  const parsed = parseVersion(version);
  const min = parseVersion(SUPPORTED_RPC_VERSION_RANGE.min);
  const max = parseVersion(SUPPORTED_RPC_VERSION_RANGE.max);
  if (!parsed || !min || !max) return false;
  return compareVersions(parsed, min) >= 0 && compareVersions(parsed, max) <= 0;
}

/**
 * Read the RPC version and decide whether it is supported. With policy `refuse`
 * an unsupported (or unreadable) version throws; with `warn` it only reports.
 */
export async function checkRpcVersion(
  rpc: Pick<EventSource, 'getVersionInfo'>,
  policy: RpcVersionPolicy
): Promise<RpcVersionCheck> {
  let version: string;
  try {
    if (!rpc.getVersionInfo) throw new Error('getVersionInfo is not available');
    version = (await rpc.getVersionInfo()).version;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (policy === 'refuse') {
      throw new RpcError(`Could not read the Soroban RPC version: ${reason}`, undefined, false);
    }
    return { version: 'unknown', supported: false, policy };
  }

  const supported = isSupportedRpcVersion(version);
  if (!supported && policy === 'refuse') {
    throw new RpcError(
      `Soroban RPC version ${version} is outside the supported range ` +
        `${SUPPORTED_RPC_VERSION_RANGE.min} - ${SUPPORTED_RPC_VERSION_RANGE.max}. ` +
        'See docs/architecture.md#soroban-rpc-compatibility.',
      undefined,
      false
    );
  }
  return { version, supported, policy };
}

export type RpcClientOptions = {
  url: string;
  timeoutMs: number;
  maxAttempts?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Extra HTTP headers sent with every request (e.g. paid provider API keys). Never logged. */
  headers?: Record<string, string>;
  /** Defaults to the limiter shared by every client of the same URL. */
  limiter?: RateLimiter;
};

/** Methods that yield to indexing when the rate limit is contended. */
const LOW_PRIORITY_METHODS = new Set(['getLedgerEntries', 'getTransaction']);

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Strip credentials and query strings (API keys) from a URL before it appears in logs or errors. */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid url>';
  }
}

/** Ledger key for a contract instance, as base64 XDR accepted by `getLedgerEntries`. */
export function contractInstanceKey(contractId: string): string {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Contract(contractId).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    })
  ).toXDR('base64');
}

/** WASM hash of a contract instance entry, or null when the entry is not a contract instance. */
export function wasmHashFromEntry(entryXdr: string): string | null {
  try {
    const entry = xdr.LedgerEntryData.fromXDR(entryXdr, 'base64');
    if (entry.switch().name !== 'contractData') return null;
    const data = entry.contractData();
    if (data.key().switch().name !== 'scvLedgerKeyContractInstance') return null;
    const executable = data.val().instance().executable();
    if (executable.switch().name !== 'contractExecutableWasm') return null;
    return executable.wasmHash().toString('hex');
  } catch {
    return null;
  }
}

async function readContractInstance(
  rpc: Pick<EventSource, 'getLedgerEntries'>,
  contractId: string,
  signal?: AbortSignal
): Promise<ContractInstance> {
  const { entries } = await rpc.getLedgerEntries({ keys: [contractInstanceKey(contractId)] }, signal);
  const entry = entries?.[0];
  return {
    wasmHash: entry?.xdr ? wasmHashFromEntry(entry.xdr) : null,
    lastModifiedLedger: entry?.lastModifiedLedgerSeq ?? null,
  };
}

export function createRpcClient(options: RpcClientOptions): EventSource {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 500;
  const safeUrl = redactUrl(options.url);
  const limiter = options.limiter ?? limiterFor(options.url);
  const headers: Record<string, string> = { 'content-type': 'application/json', ...options.headers };
  let nextId = 1;

  async function callOnce<T>(
    method: string,
    params?: unknown,
    signal?: AbortSignal,
    maxBytes?: number
  ): Promise<T> {
    if (signal?.aborted) throw new RpcAbortError();
    let response: Response;
    try {
      await limiter.acquire(LOW_PRIORITY_METHODS.has(method) ? 'low' : 'high', signal);
      response = await fetchImpl(options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)])
          : AbortSignal.timeout(options.timeoutMs),
      });
    } catch (err) {
      if (signal?.aborted) throw new RpcAbortError();
      const reason = err instanceof Error ? err.name : 'unknown';
      throw new RpcError(`${method} to ${safeUrl} failed: ${reason}`, undefined, true);
    }

    if (!response.ok) {
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
        if (retryAfterMs !== null) limiter.pause(retryAfterMs);
      }
      const retryable = response.status === 429 || response.status >= 500;
      throw new RpcError(`${method} to ${safeUrl} returned HTTP ${response.status}`, undefined, retryable);
    }

    let raw = '';
    let body: { result?: T; error?: { code: number; message: string } } | null;
    try {
      raw = await abortable(response.text(), signal);
      body = JSON.parse(raw) as typeof body;
    } catch {
      if (signal?.aborted) throw new RpcAbortError();
      const contentType = response.headers.get('content-type') ?? 'unknown';
      logger.warn('RPC returned a non-JSON body', {
        method,
        url: safeUrl,
        contentType,
        body: raw.slice(0, 200),
      });
      throw new RpcError(`${method} to ${safeUrl} returned a non-JSON body`, undefined, true);
    }

    if (body === null || typeof body !== 'object') {
      throw new RpcError(`${method} to ${safeUrl} returned a non-JSON body`, undefined, true);
    }

    if (body.error) {
      const range = RANGE_RE.exec(body.error.message);
      if (range) {
        throw new LedgerRangeError(body.error.message, Number(range[1]), Number(range[2]));
      }
      // -32600 is "invalid request". The RPC uses it for out-of-range ledgers and
      // cursors, but the message wording has changed between releases, so ask
      // getHealth for the retained window instead of trusting the text.
      if (body.error.code === -32600) {
        const health = await callOnce<HealthResult>('getHealth');
        if (health.oldestLedger !== undefined && health.latestLedger !== undefined) {
          throw new LedgerRangeError(body.error.message, health.oldestLedger, health.latestLedger);
        }
      }
      // -32603 is the JSON-RPC "internal error" code; treat it as transient.
      throw new RpcError(`${method}: ${body.error.message}`, body.error.code, body.error.code === -32603);
    }
    if (body.result === undefined) {
      throw new RpcError(`${method}: response had no result`, undefined, true);
    }
    return body.result;
  }

  async function call<T>(
    method: string,
    params?: unknown,
    signal?: AbortSignal,
    maxBytes?: number
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await callOnce<T>(method, params, signal, maxBytes);
      } catch (err) {
        if (signal?.aborted) throw new RpcAbortError();
        if (!(err instanceof RpcError) || !err.retryable || attempt >= maxAttempts) throw err;
        const delay = baseDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() / 2);
        await abortable(sleep(delay), signal);
      }
    }
  }

  const client: EventSource = {
    async getEvents(params, signal) {
      const pagination =
        params.cursor !== undefined
          ? { cursor: params.cursor, limit: params.limit }
          : { limit: params.limit };
      const result = await call<unknown>(
        'getEvents',
        {
          ...(params.startLedger !== undefined ? { startLedger: params.startLedger } : {}),
          ...(params.endLedger !== undefined ? { endLedger: params.endLedger } : {}),
          filters: [
            {
              type: 'contract',
              contractIds: params.contractIds ?? (params.contractId ? [params.contractId] : []),
            },
          ],
          pagination,
        },
        signal
      );
      return parseRpcResult<GetEventsResult>('getEvents', getEventsResultSchema, result);
    },
    getHealth(signal) {
      return call<HealthResult>('getHealth', undefined, signal);
    },
    getNetwork(signal) {
      return call<NetworkResult>('getNetwork', undefined, signal);
    },
    getLedgerEntries(params, signal) {
      return call<GetLedgerEntriesResult>('getLedgerEntries', { keys: params.keys }, signal);
    },
    getContractInstance(contractId, signal) {
      return readContractInstance(client, contractId, signal);
    },
    getVersionInfo() {
      return call<VersionInfo>('getVersionInfo');
    },
    getTransaction(hash) {
      return call<GetTransactionResult>('getTransaction', { hash });
    },
  };
  return client;
}

export type FailoverOptions = {
  /** Endpoint URLs, primary first. */
  urls: string[];
  timeoutMs: number;
  /** Consecutive failures before an endpoint is skipped for the cool-down. */
  failureThreshold?: number;
  /** How long a failed endpoint is skipped before it is retried. */
  cooldownMs?: number;
  /** Ledger the indexer has already scanned; endpoints behind it are skipped. */
  cursorLedger?: () => number | undefined;
  now?: () => number;
  /** Extra HTTP headers sent with every request to every endpoint. Never logged. */
  headers?: Record<string, string>;
  createClient?: (url: string) => EventSource;
};

type EndpointState = {
  url: string;
  client: EventSource;
  failures: number;
  /** Timestamp until which the endpoint is skipped after hitting the threshold. */
  cooldownUntil: number;
  /** Latest ledger reported by the endpoint's last health check, if any. */
  latestLedger?: number;
};

/**
 * EventSource that spreads requests over several RPC endpoints.
 *
 * An endpoint is skipped after `failureThreshold` consecutive failures until
 * `cooldownMs` elapses, and endpoints whose `latestLedger` is behind the saved
 * cursor are skipped so a lagging replica cannot stall indexing.
 */
export function createFailoverEventSource(options: FailoverOptions): EventSource {
  const threshold = options.failureThreshold ?? 3;
  const cooldownMs = options.cooldownMs ?? 60000;
  const now = options.now ?? Date.now;
  const createClient =
    options.createClient ??
    ((url: string) =>
      createRpcClient({
        url,
        timeoutMs: options.timeoutMs,
        ...(options.headers ? { headers: options.headers } : {}),
      }));
  const endpoints: EndpointState[] = options.urls.map((url) => ({
    url,
    client: createClient(url),
    failures: 0,
    cooldownUntil: 0,
  }));
  let active = 0;

  function available(endpoint: EndpointState): boolean {
    if (endpoint.cooldownUntil > now()) return false;
    const cursor = options.cursorLedger?.();
    if (cursor !== undefined && endpoint.latestLedger !== undefined && endpoint.latestLedger < cursor) {
      return false;
    }
    return true;
  }

  /** Endpoints to try, starting at the active one and wrapping around. */
  function candidates(): EndpointState[] {
    const ordered = [...endpoints.slice(active), ...endpoints.slice(0, active)];
    const usable = ordered.filter(available);
    // Everything is cooling down or behind the cursor: try them all rather than stall.
    return usable.length > 0 ? usable : ordered;
  }

  function succeeded(endpoint: EndpointState): void {
    endpoint.failures = 0;
    endpoint.cooldownUntil = 0;
    active = endpoints.indexOf(endpoint);
  }

  function failed(endpoint: EndpointState): void {
    endpoint.failures++;
    if (endpoint.failures >= threshold) {
      endpoint.cooldownUntil = now() + cooldownMs;
      logger.warn('RPC endpoint failed; cooling down', {
        endpoint: redactUrl(endpoint.url),
        failures: endpoint.failures,
        cooldownMs,
      });
    }
  }

  async function attempt<T>(method: string, run: (client: EventSource) => Promise<T>): Promise<T> {
    const tried = candidates();
    let lastError: unknown;
    for (const endpoint of tried) {
      try {
        const result = await run(endpoint.client);
        succeeded(endpoint);
        return result;
      } catch (err) {
        lastError = err;
        // Shutdown cancelled the call: that says nothing about the endpoint.
        if (isAbortError(err)) throw err;
        // A ledger-range error is a valid answer from a healthy endpoint.
        if (err instanceof LedgerRangeError) {
          succeeded(endpoint);
          throw err;
        }
        failed(endpoint);
        logger.warn('RPC endpoint request failed', {
          method,
          endpoint: redactUrl(endpoint.url),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    throw lastError;
  }

  const source: EventSource = {
    get activeEndpoint() {
      return redactUrl(endpoints[active]?.url ?? '');
    },
    getEvents(params, signal) {
      return attempt('getEvents', (client) => client.getEvents(params, signal));
    },
    async getHealth(signal) {
      const health = await attempt('getHealth', (client) => client.getHealth(signal));
      const endpoint = endpoints[active];
      if (endpoint) endpoint.latestLedger = health.latestLedger;
      return health;
    },
    getNetwork(signal) {
      return attempt('getNetwork', (client) => client.getNetwork(signal));
    },
    getLedgerEntries(params, signal) {
      return attempt('getLedgerEntries', (client) => client.getLedgerEntries(params, signal));
    },
    getContractInstance(contractId, signal) {
      return readContractInstance(source, contractId, signal);
    },
    getVersionInfo() {
      return attempt('getVersionInfo', (client) => {
        if (!client.getVersionInfo) throw new RpcError('getVersionInfo is not supported', undefined, false);
        return client.getVersionInfo();
      });
    },
    getTransaction(hash) {
      return attempt('getTransaction', (client) => {
        if (!client.getTransaction) throw new RpcError('getTransaction is not supported', undefined, false);
        return client.getTransaction(hash);
      });
    },
  };
  return source;
}
