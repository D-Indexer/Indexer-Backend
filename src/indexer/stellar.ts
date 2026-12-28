import type { Pool, PoolClient } from 'pg';
import { FeeBumpTransaction, MuxedAccount, Networks, TransactionBuilder, xdr } from '@stellar/stellar-base';
import { decodeEvent, decodeTopic, DecodedEvent, EventDecodeError } from './decode';
import { applyEvent, cacheTagsFor } from './handlers';
import {
  contractInstanceKey,
  EventSource,
  GetEventsParams,
  GetEventsResult,
  GetTransactionResult,
  isAbortError,
  LedgerRangeError,
  RawEvent,
  RpcError,
  wasmHashFromEntry,
} from './rpc';
import { logger } from '../utils/logger';
import { runWithContext } from '../utils/context';

/** Subscriber types that receive an outbox row for every applied event. */
export const OUTBOX_SUBSCRIBERS = ['webhook', 'changes'] as const;
export type OutboxSubscriber = (typeof OUTBOX_SUBSCRIBERS)[number];

/** Stable idempotency key for an outbox row; sinks must dedupe on it. */
export function outboxIdempotencyKey(eventId: string, subscriber: string): string {
  return `${eventId}:${subscriber}`;
}

/** Ledger span covered by each `contract_events` partition. */
export const PARTITION_LEDGER_SPAN = 1_000_000;
/** How many partitions beyond the current one to keep ready. */
export const PARTITION_LOOKAHEAD = 2;

/** indexer_state keys. */
export const STATE = {
  cursor: 'cursor',
  startLedger: 'start_ledger',
  lastLedger: 'last_ledger',
  lastSuccessAt: 'last_success_at',
  status: 'status',
  lastError: 'last_error',
  lastGap: 'last_gap',
  cursorRecovered: 'cursor_recovered',
  networkPassphrase: 'network_passphrase',
  wasmHash: 'wasm_hash',
  wasmUpgrade: 'wasm_upgrade',
  enrichCursor: 'enrichment_cursor',
} as const;

export type IndexerStatus =
  'ok' | 'error' | 'retention_gap' | 'cursor_invalid' | 'wasm_upgrade' | 'fatal_db_error';
export type WasmUpgradePolicy = 'halt' | 'warn';
export type RetentionGapPolicy = 'halt' | 'skip';

export type Db = Pick<Pool, 'connect' | 'query'>;

export type IndexerConfig = {
  contractId: string;
  /** Index several contracts through one cursor; defaults to `[contractId]`. */
  contractIds?: string[];
  /** Network name recorded with every row the indexer writes. */
  network?: string;
  /** Passphrase the RPC must report; checked by validateStartup. */
  networkPassphrase?: string;
  startLedgers?: Record<string, number>;
  pollIntervalMs: number;
  /** Shortest delay between ticks while behind the chain tip (see adaptiveDelay). */
  catchUpIntervalMs?: number;
  ledgerCloseTimeMs?: number;
  pageLimit: number;
  /** Approximate byte budget for one page. Defaults to DEFAULT_MAX_PAGE_BYTES. */
  maxPageBytes?: number;
  /** First ledger to index when there is no saved cursor. Defaults to the RPC's oldest ledger. */
  startLedger?: number;
  onRetentionGap: RetentionGapPolicy;
  maxBackoffMs: number;
  /** Max pages fetched back-to-back in one tick while catching up. */
  maxPagesPerTick?: number;
  /**
   * Max attempts to resume after a retention gap while the RPC's oldest retained
   * ledger keeps moving forward. Defaults to 5.
   */
  maxGapResumeAttempts?: number;
  /** Halt when more than this share of a page's known events is rejected. Defaults to 0.5. */
  maxRejectionRate?: number;
  /** Smallest number of known events the rejection rate is computed on. */
  minRejectionSample?: number;
  /** Expected contract WASM hashes; empty allows any. */
  wasmAllowList?: string[];
  onWasmUpgrade?: WasmUpgradePolicy;
  /** Fetch transaction details in the background. Defaults to true. */
  enrichTransactions?: boolean;
  enrichBatchSize?: number;
  /** Deadline for one tick. */
  tickTimeoutMs?: number;
  /** How long stop() waits for the in-flight tick. Defaults to tickTimeoutMs. */
  shutdownTimeoutMs?: number;
};

/**
 * Purges CDN cache entries by surrogate key after a page commits. Implementations
 * must be best-effort: the indexer logs and swallows their failures.
 */
export interface CachePurger {
  purge(keys: string[]): Promise<void>;
}

/** Default purger: does nothing (no CDN configured). */
export const noopCachePurger: CachePurger = { purge: async () => undefined };

/** Progress callbacks from the poll loop, used by the embedded health server. */
export interface IndexerObserver {
  tickFinished?(): void;
  pageIndexed?(ledger: number): void;
  tickFailed?(backoffMs: number): void;
  halted?(): void;
}

export type IndexerDependencies = {
  db: Db;
  rpc: EventSource;
  config: IndexerConfig;
  onCidApplied?: (cid: string) => void | Promise<void>;
  /** Defaults to noopCachePurger. */
  purger?: CachePurger;
  observer?: IndexerObserver;
  /** Aborts in-flight RPC calls and stops the loop. */
  signal?: AbortSignal;
};

export type PageResult = {
  applied: number;
  ignored: number;
  rejected: number;
  duplicates: number;
  orphaned: number;
};

export type PageOptions = Pick<IndexerConfig, 'network' | 'maxRejectionRate' | 'minRejectionSample'> &
  Pick<IndexerDependencies, 'onCidApplied' | 'purger'>;

/** Channel used to announce committed pages to API replicas. */
export const INDEXED_CHANNEL = 'folder_indexed';

/** Postgres NOTIFY payloads must stay below 8000 bytes. */
export const MAX_NOTIFY_PAYLOAD_BYTES = 8000;

export type IndexedNotification = {
  last_ledger: number;
  /** Compact list of affected entity keys; empty when `full_refresh` is set. */
  keys: string[];
  /** True when the key list was truncated; consumers must re-read all state. */
  full_refresh: boolean;
};

/**
 * Build the `folder_indexed` payload for a committed page, truncating the key
 * list so the serialized JSON stays under the NOTIFY payload limit. When even
 * a single key would overflow, fall back to a full-refresh signal.
 */
export function buildIndexedNotification(lastLedger: number, keys: Iterable<string>): string {
  const unique = [...new Set(keys)];
  const encode = (list: string[], fullRefresh: boolean) =>
    JSON.stringify({
      last_ledger: lastLedger,
      keys: list,
      full_refresh: fullRefresh,
    } satisfies IndexedNotification);

  const full = encode(unique, false);
  if (Buffer.byteLength(full, 'utf8') <= MAX_NOTIFY_PAYLOAD_BYTES) return full;

  // Drop keys from the end until the payload fits, then flag a full refresh so
  // consumers know the list is incomplete.
  let kept = unique.length;
  while (kept > 0) {
    kept--;
    const candidate = encode(unique.slice(0, kept), true);
    if (Buffer.byteLength(candidate, 'utf8') <= MAX_NOTIFY_PAYLOAD_BYTES) return candidate;
  }
  return encode([], true);
}

/** Stellar closes a ledger roughly every 5 s; used when the RPC omits `ledgerClosedAt`. */
export const DEFAULT_LEDGER_CLOSE_TIME_MS = 5000;

/** How far behind the chain tip the indexer is, in ledgers. */
export type ChainLag = { lagLedgers: number; latestLedger: number; scannedLedger: number };

/**
 * Delay before the next tick, adapted to how far the indexer is behind the
 * chain tip. Caught up (or ahead) keeps the configured interval; behind, the
 * delay shrinks in proportion to the lag so events become queryable sooner,
 * but never below `minIntervalMs` and never above `pollIntervalMs`.
 */
export function adaptiveDelay(
  config: Pick<IndexerConfig, 'pollIntervalMs' | 'catchUpIntervalMs' | 'ledgerCloseTimeMs'>,
  lag: ChainLag | null
): number {
  const max = config.pollIntervalMs;
  if (!lag || lag.lagLedgers <= 0) return max;
  const closeTime = config.ledgerCloseTimeMs ?? DEFAULT_LEDGER_CLOSE_TIME_MS;
  const min = Math.min(config.catchUpIntervalMs ?? max, max);
  return Math.max(min, Math.min(max, lag.lagLedgers * closeTime));
}

/** Thrown when the contract's WASM hash changed and the policy is to halt. */
export class WasmUpgradeError extends Error {
  constructor(
    readonly previousHash: string | null,
    readonly currentHash: string,
    readonly allowListed: boolean
  ) {
    super(
      `Contract WASM hash changed from ${previousHash ?? '(unknown)'} to ${currentHash}` +
        (allowListed ? '' : ', which is not in INDEXER_WASM_ALLOW_LIST') +
        '. Indexing is halted; see docs/operations.md#wasm-upgrade.'
    );
    this.name = 'WasmUpgradeError';
  }
}

/** Thrown when too many known events in one page were rejected. */
export class RejectionRateError extends Error {
  constructor(
    readonly rejected: number,
    readonly known: number,
    readonly maxRate: number
  ) {
    super(
      `${rejected} of ${known} known events in the page were rejected ` +
        `(> ${maxRate}); the cursor was not advanced. See docs/operations.md#rejection-rate.`
    );
    this.name = 'RejectionRateError';
  }
}

/** An RPC paging cursor: `<TOID>-<op index>`, both decimal, e.g. `0024284788768636927-4294967295`. */
const CURSOR_PATTERN = /^\d{1,20}-\d{1,10}$/;

/** True when `cursor` is a well-formed RPC paging cursor pointing at a positive ledger. */
export function isValidCursor(cursor: string): boolean {
  return CURSOR_PATTERN.test(cursor) && ledgerFromCursor(cursor) > 0;
}

export class CursorInvalidError extends Error {
  constructor(readonly cursor: string) {
    super(
      `Saved cursor ${JSON.stringify(cursor)} is not a valid RPC paging cursor and there is no valid ` +
        'last_ledger to fall back to. Run `npm run indexer -- reset-cursor <ledger>` to resume ' +
        'indexing. See docs/operations.md#invalid-cursor.'
    );
    this.name = 'CursorInvalidError';
  }
}

export class RetentionGapError extends Error {
  constructor(
    readonly requestedLedger: number,
    readonly oldestLedger: number
  ) {
    super(
      `Saved cursor is at ledger ${requestedLedger}, but the RPC only retains ledgers from ` +
        `${oldestLedger}. Events in ${requestedLedger}..${oldestLedger - 1} are no longer available ` +
        'from getEvents. See docs/operations.md#retention-gap to recover.'
    );
    this.name = 'RetentionGapError';
  }
}

/** Ledger encoded in an RPC paging cursor / event id (a TOID: ledger << 32 | tx/op bits). */
export function ledgerFromCursor(cursor: string): number {
  const toid = BigInt(cursor.split('-', 1)[0] ?? '');
  return Number(toid >> 32n);
}

function scannedLedger(page: GetEventsResult): number {
  try {
    return ledgerFromCursor(page.cursor);
  } catch {
    return page.events[page.events.length - 1]?.ledger ?? page.latestLedger;
  }
}

/**
 * indexer_state is keyed by (network, key). A database serves one network
 * (validateStartup refuses another), so every writer and reader (the indexer,
 * its CLI and the API's readiness checks) uses the default network key.
 */
export async function readState(db: Pick<Pool, 'query'>): Promise<Partial<Record<string, string>>> {
  const { rows } = await db.query<{ key: string; value: string }>('SELECT key, value FROM indexer_state');
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

/** Name of the partition covering `ledger` (range [start, start + span)). */
export function partitionNameForLedger(ledger: number, span = PARTITION_LEDGER_SPAN): string {
  const start = Math.floor(ledger / span) * span;
  return `contract_events_p${start}`;
}

/** Serialises partition creation, which CREATE TABLE IF NOT EXISTS alone doesn't. */
const PARTITION_LOCK_KEY = 0x1d1e7e6;

/**
 * Create the partition covering `ledger` (and the next `lookahead` ones) if
 * missing. Safe to call from concurrent page transactions: creation is
 * serialised by a transaction advisory lock, taken only when something is
 * missing. A range that already has rows in the default partition is left
 * there, because Postgres refuses to split them out.
 */
export async function ensurePartitions(
  db: Pick<Pool, 'query'>,
  ledger: number,
  lookahead = PARTITION_LOOKAHEAD,
  span = PARTITION_LEDGER_SPAN
): Promise<void> {
  if (!Number.isFinite(ledger) || ledger < 0) return;
  const first = Math.floor(ledger / span) * span;
  for (let i = 0; i <= lookahead; i++) {
    const start = first + i * span;
    const end = start + span;
    const name = partitionNameForLedger(start, span);
    const { rows } = await db.query<{ skip: boolean }>(
      `SELECT to_regclass($1) IS NOT NULL
              OR EXISTS (SELECT 1 FROM contract_events_default WHERE ledger >= $2 AND ledger < $3) AS skip`,
      [name, start, end]
    );
    if (rows[0]?.skip) continue;
    await db.query('SELECT pg_advisory_xact_lock($1)', [PARTITION_LOCK_KEY]);
    await db.query(
      `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF contract_events
         FOR VALUES FROM (${start}) TO (${end})`
    );
  }
}

export async function writeState(
  db: Pick<Pool, 'query'>,
  entries: Partial<Record<string, string | null>>
): Promise<void> {
  for (const [key, value] of Object.entries(entries)) {
    if (value === null || value === undefined) {
      await db.query('DELETE FROM indexer_state WHERE key = $1', [key]);
    } else if (key === STATE.lastSuccessAt) {
      // Stamped with the database clock, so a skewed host clock can't make the
      // indexer look stale (see readStaleness).
      await db.query(
        `INSERT INTO indexer_state (key, value, version, updated_at)
         VALUES ($1, to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 1, NOW())
         ON CONFLICT (network, key) DO UPDATE
           SET value = EXCLUDED.value, version = indexer_state.version + 1, updated_at = NOW()`,
        [key]
      );
    } else {
      await db.query(
        `INSERT INTO indexer_state (key, value, version, updated_at) VALUES ($1, $2, 1, NOW())
         ON CONFLICT (network, key) DO UPDATE
           SET value = EXCLUDED.value, version = indexer_state.version + 1, updated_at = NOW()`,
        [key, value]
      );
    }
  }
}

export type GapReason = 'retention' | 'config' | 'manual' | 'discontinuity';

export type GapRecord = {
  reason: GapReason;
  /** First ledger that was not indexed. */
  missedFrom: number;
  /** Last ledger that was not indexed (inclusive). */
  missedTo: number;
  /** Ledger the indexer resumed at. */
  resumedAt: number;
};

export type GapRow = {
  id: number;
  reason: GapReason;
  missed_from: number;
  missed_to: number;
  resumed_at: number;
  filled_at: Date | null;
  detected_at: Date;
};

/**
 * Record a gap in `index_gaps` and refresh `indexer_state.last_gap` from the
 * newest row, in one transaction. Rows never overlap: a range that starts at or
 * before the newest row's `missed_to` is merged into it.
 */
export async function recordGap(db: Db, gap: GapRecord): Promise<void> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<GapRow>(
      'SELECT * FROM index_gaps ORDER BY missed_to DESC, id DESC LIMIT 1 FOR UPDATE'
    );
    const newest = rows[0];
    if (newest && gap.missedFrom <= newest.missed_to) {
      await client.query(
        `UPDATE index_gaps
            SET missed_from = LEAST(missed_from, $2), missed_to = GREATEST(missed_to, $3),
                resumed_at = GREATEST(resumed_at, $4)
          WHERE id = $1`,
        [newest.id, gap.missedFrom, gap.missedTo, gap.resumedAt]
      );
    } else {
      await client.query(
        `INSERT INTO index_gaps (reason, missed_from, missed_to, resumed_at) VALUES ($1, $2, $3, $4)`,
        [gap.reason, gap.missedFrom, gap.missedTo, gap.resumedAt]
      );
    }
    const { rows: latest } = await client.query<GapRow>(
      'SELECT * FROM index_gaps ORDER BY missed_to DESC, id DESC LIMIT 1'
    );
    const row = latest[0];
    await writeState(client, {
      [STATE.lastGap]: JSON.stringify({
        id: row?.id ?? null,
        reason: row?.reason ?? gap.reason,
        missedFrom: row?.missed_from ?? gap.missedFrom,
        missedTo: row?.missed_to ?? gap.missedTo,
        resumedAt: row?.resumed_at ?? gap.resumedAt,
        at: (row?.detected_at ?? new Date()).toISOString(),
      }),
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** List recorded gaps, newest first. `openOnly` skips rows with `filled_at` set. */
export async function listGaps(
  db: Pick<Pool, 'query'>,
  options: { openOnly?: boolean } = {}
): Promise<GapRow[]> {
  const { rows } = await db.query<GapRow>(
    `SELECT * FROM index_gaps ${options.openOnly ? 'WHERE filled_at IS NULL' : ''}
      ORDER BY missed_from DESC, id DESC`
  );
  return rows;
}

/** Mark a gap filled (backfilled). Returns false when no such gap exists. */
export async function markGapFilled(db: Pick<Pool, 'query'>, id: number): Promise<boolean> {
  const { rowCount } = await db.query(
    'UPDATE index_gaps SET filled_at = COALESCE(filled_at, NOW()) WHERE id = $1',
    [id]
  );
  return (rowCount ?? 0) > 0;
}

/** Thrown when the indexer refuses to start because of a network/contract mismatch. */
export class StartupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupValidationError';
  }
}

/**
 * Startup checks: the RPC must serve the configured network, the contract must
 * exist on it, and the database must not have been used with another network.
 * Logs the network, protocol version and contract WASM hash on success.
 */
export async function validateStartup(deps: IndexerDependencies): Promise<void> {
  const { contractId, networkPassphrase } = deps.config;
  const network = await deps.rpc.getNetwork(deps.signal);

  if (networkPassphrase && network.passphrase !== networkPassphrase) {
    throw new StartupValidationError(
      `RPC network passphrase "${network.passphrase}" does not match ` +
        `STELLAR_NETWORK_PASSPHRASE "${networkPassphrase}". Refusing to index.`
    );
  }

  const { entries } = await deps.rpc.getLedgerEntries(
    { keys: [contractInstanceKey(contractId)] },
    deps.signal
  );
  const entry = entries?.[0];
  if (!entry) {
    throw new StartupValidationError(
      `Contract ${contractId} was not found on network "${network.passphrase}". ` +
        'Check FOLDER_CONTRACT_ID and STELLAR_RPC_URL.'
    );
  }

  const state = await readState(deps.db, deps.config.network);
  const stored = state[STATE.networkPassphrase];
  if (stored && stored !== network.passphrase) {
    throw new StartupValidationError(
      `Database was last used with network passphrase "${stored}", but the RPC serves ` +
        `"${network.passphrase}". Refusing to start; use a database for this network or reset it.`
    );
  }
  if (!stored) await writeState(deps.db, { [STATE.networkPassphrase]: network.passphrase });

  logger.info('Indexer startup checks passed', {
    network: network.passphrase,
    protocolVersion: network.protocolVersion ?? null,
    contractId,
    wasmHash: entry.xdr ? wasmHashFromEntry(entry.xdr) : null,
  });
}

export type DbErrorClass = 'deterministic' | 'transient' | 'fatal';

/**
 * SQLSTATE table. Anything not listed is treated as `transient`: an unknown
 * failure is retried rather than halting the indexer.
 */
const DB_ERROR_CLASSES: Record<string, DbErrorClass> = {
  // Data exceptions: the event contradicts the read model. Retrying is futile.
  '22001': 'deterministic', // string_data_right_truncation
  '22003': 'deterministic', // numeric_value_out_of_range
  '22007': 'deterministic', // invalid_datetime_format
  '22008': 'deterministic', // datetime_field_overflow
  '22012': 'deterministic', // division_by_zero
  '22021': 'deterministic', // character_not_in_repertoire
  '22P02': 'deterministic', // invalid_text_representation
  '22P05': 'deterministic', // untranslatable_character
  // Integrity constraint violations: same event, same failure.
  '23502': 'deterministic', // not_null_violation
  '23503': 'deterministic', // foreign_key_violation
  '23505': 'deterministic', // unique_violation
  '23514': 'deterministic', // check_violation
  '23P01': 'deterministic', // exclusion_violation
  // Transient: retry the page immediately.
  '40001': 'transient', // serialization_failure
  '40P01': 'transient', // deadlock_detected
  '57P01': 'transient', // admin_shutdown
  '57P02': 'transient', // crash_shutdown
  '57P03': 'transient', // cannot_connect_now
  '57014': 'transient', // query_canceled (statement_timeout)
  '55P03': 'transient', // lock_not_available (lock_timeout)
  '53300': 'transient', // too_many_connections
  // Fatal: retrying cannot help; an operator must intervene.
  '28P01': 'fatal', // invalid_password
  '28000': 'fatal', // invalid_authorization_specification
  '3D000': 'fatal', // invalid_catalog_name
  '42P01': 'fatal', // undefined_table
  '42703': 'fatal', // undefined_column
  '42501': 'fatal', // insufficient_privilege
};

/**
 * Classify a Postgres error by SQLSTATE. `deterministic` errors are the event's
 * fault (reject it), `transient` ones are retried, `fatal` ones halt indexing.
 */
export function classifyDbError(err: unknown): DbErrorClass {
  const code = (err as { code?: unknown })?.code;
  if (typeof code !== 'string') return 'transient';
  const known = DB_ERROR_CLASSES[code];
  // Class 08 (connection exceptions) and anything unlisted is worth retrying.
  return known ?? 'transient';
}

/**
 * Indexer staleness measured entirely by the database: `lagSeconds` is
 * `NOW() - updated_at` for `last_success_at`, so a skewed API host clock cannot
 * change the result. `lagSeconds` is null when the indexer never succeeded.
 */
export async function readStaleness(
  db: Pick<Pool, 'query'>,
  staleAfterMs: number
): Promise<{ lagSeconds: number | null; stale: boolean }> {
  const { rows } = await db.query<{ lag_seconds: string | null }>(
    `SELECT EXTRACT(EPOCH FROM (NOW() - updated_at))::text AS lag_seconds
       FROM indexer_state WHERE key = $1`,
    [STATE.lastSuccessAt]
  );
  const raw = rows[0]?.lag_seconds;
  const lagSeconds = raw === null || raw === undefined ? null : Math.max(0, Number(raw));
  const stale = lagSeconds === null || !Number.isFinite(lagSeconds) || lagSeconds * 1000 > staleAfterMs;
  return { lagSeconds: lagSeconds !== null && Number.isFinite(lagSeconds) ? lagSeconds : null, stale };
}

/**
 * Postgres errors that are deterministic for a given event: data exceptions
 * (class 22, e.g. out of range) and constraint violations (class 23).
 * Retrying would fail forever, so the event is rejected instead.
 */
export function isDeterministicDbError(err: unknown): boolean {
  return classifyDbError(err) === 'deterministic';
}

/** Thrown when the database reports an error that retrying cannot fix. */
export class FatalDbError extends Error {
  constructor(
    readonly code: string,
    readonly cause: unknown
  ) {
    super(
      `Fatal database error ${code}: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        'Indexing is halted; see docs/operations.md#fatal-database-error.'
    );
    this.name = 'FatalDbError';
  }
}

/** Immediate retries for transient database errors before falling back to tick backoff. */
export const DB_RETRY_ATTEMPTS = 3;
export const DB_RETRY_BASE_MS = 25;

/** Small jitter so concurrent indexers don't retry in lockstep. */
function retryJitter(attempt: number): number {
  return Math.floor(Math.random() * DB_RETRY_BASE_MS * attempt);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run `fn`, retrying transient database errors up to `DB_RETRY_ATTEMPTS` times
 * with small jitter. Fatal errors are wrapped in a FatalDbError; deterministic
 * and unknown errors are rethrown unchanged.
 */
export async function withDbRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      // Our own verdicts about the page aren't database errors.
      if (err instanceof RejectionRateError) throw err;
      const kind = classifyDbError(err);
      if (kind === 'fatal') {
        throw new FatalDbError((err as { code: string }).code, err);
      }
      if (kind !== 'transient' || attempt >= DB_RETRY_ATTEMPTS) throw err;
      const delay = retryJitter(attempt + 1);
      logger.warn('Transient database error; retrying page', {
        code: (err as { code?: string }).code,
        attempt: attempt + 1,
        delayMs: delay,
      });
      if (delay > 0) await sleep(delay);
    }
  }
}

/**
 * Decompose an RPC event id (a TOID: `ledger << 32 | txOrder << 12 | opOrder`,
 * followed by `-<eventIndex>`) into its ordering columns. Returns nulls when the
 * id doesn't have the expected shape, so the row is still stored.
 */
export function parseEventId(id: string): {
  toid: string | null;
  txOrder: number | null;
  opOrder: number | null;
  eventIndex: number | null;
} {
  const match = /^(\d+)-(\d+)$/.exec(id);
  if (!match) return { toid: null, txOrder: null, opOrder: null, eventIndex: null };
  const toid = BigInt(match[1] ?? '');
  const eventIndex = Number(match[2]);
  if (!Number.isSafeInteger(eventIndex))
    return { toid: null, txOrder: null, opOrder: null, eventIndex: null };
  return {
    toid: toid.toString(),
    txOrder: Number((toid >> 12n) & 0xfffffn),
    opOrder: Number(toid & 0xfffn),
    eventIndex,
  };
}

/** An event with everything needed to (re-)apply it and announce it. */
type StoredEvent = {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId: string;
  decoded: DecodedEvent;
};

type AppliedEvents = { outcome: 'applied' | 'orphaned'; applied: StoredEvent[] };

/**
 * Apply an event, announce it in the outbox and, when it created a parent row,
 * re-apply the orphans that were waiting for it. Returns every event applied.
 */
async function applyStored(client: PoolClient, network: string, stored: StoredEvent): Promise<AppliedEvents> {
  const outcome = await applyEvent(
    {
      db: client,
      network,
      contractId: stored.contractId,
      eventId: stored.id,
      ledger: stored.ledger,
      at: new Date(stored.ledgerClosedAt),
    },
    stored.decoded
  );
  if (outcome === 'orphaned') return { outcome, applied: [] };
  await enqueueOutbox(client, stored);

  const applied = [stored];
  const { decoded } = stored;
  if (decoded.topic === 'folder_cl' || decoded.topic === 'port_mint') {
    applied.push(...(await reapplyOrphans(client, network, stored.contractId, decoded.owner)));
  } else if (decoded.topic === 'port_xfer') {
    applied.push(...(await reapplyOrphans(client, network, stored.contractId, decoded.to)));
  }
  return { outcome, applied };
}

/**
 * Re-apply orphaned events for `owner` now that a parent row exists. An orphan
 * older than the state it would overwrite is left alone: the parent event
 * already carries newer state. Returns the events that were applied.
 */
async function reapplyOrphans(
  client: PoolClient,
  network: string,
  contractId: string,
  owner: string
): Promise<StoredEvent[]> {
  const { rows } = await client.query<{
    id: string;
    ledger: number;
    ledger_closed_at: Date;
    tx_hash: string;
    data: DecodedEvent;
  }>(
    `SELECT e.id, e.ledger, e.ledger_closed_at, e.tx_hash, e.data
       FROM contract_events e
      WHERE e.status = 'orphaned' AND e.contract_id = $2
        AND COALESCE(e.data->>'owner', e.data->>'from') = $1
        AND NOT EXISTS (
          SELECT 1 FROM portfolios p
           WHERE p.owner = $1 AND p.last_event_id COLLATE "C" > e.id COLLATE "C")
        AND NOT EXISTS (
          SELECT 1 FROM folders f
           WHERE f.owner = $1 AND e.topic = 'tmpl_set' AND f.template_id IS NOT NULL
             AND f.last_event_id COLLATE "C" > e.id COLLATE "C")
      ORDER BY e.ledger, e.id COLLATE "C"`,
    [owner, contractId]
  );

  const applied: StoredEvent[] = [];
  for (const row of rows) {
    const stored: StoredEvent = {
      id: row.id,
      ledger: row.ledger,
      ledgerClosedAt: new Date(row.ledger_closed_at).toISOString(),
      txHash: row.tx_hash,
      contractId,
      decoded: row.data,
    };
    const result = await applyInSavepoint(client, network, stored);
    if (result.outcome === 'orphaned') continue;
    await setEventStatus(client, stored, result.outcome, result.error);
    applied.push(...result.applied);
  }
  return applied;
}

type SavepointResult = {
  outcome: 'applied' | 'orphaned' | 'rejected';
  error: string | null;
  applied: StoredEvent[];
};

/**
 * A deterministic DB error means the event contradicts the read model. Undo
 * only that event's writes and report it as rejected, so one bad event can't
 * block the page forever.
 */
async function applyInSavepoint(
  client: PoolClient,
  network: string,
  stored: StoredEvent
): Promise<SavepointResult> {
  await client.query('SAVEPOINT apply_event');
  try {
    const result = await applyStored(client, network, stored);
    await client.query('RELEASE SAVEPOINT apply_event');
    return { ...result, error: null };
  } catch (err) {
    if (!isDeterministicDbError(err)) throw err;
    await client.query('ROLLBACK TO SAVEPOINT apply_event');
    await client.query('RELEASE SAVEPOINT apply_event');
    const error = err instanceof Error ? err.message : String(err);
    logger.warn('Rejected contract event the database refused', {
      id: stored.id,
      topic: stored.decoded.topic,
      error,
    });
    return { outcome: 'rejected', error, applied: [] };
  }
}

async function setEventStatus(
  client: PoolClient,
  event: Pick<StoredEvent, 'id' | 'ledger'>,
  status: 'applied' | 'orphaned' | 'rejected',
  error: string | null
): Promise<void> {
  await client.query('UPDATE contract_events SET status = $3, error = $4 WHERE ledger = $1 AND id = $2', [
    event.ledger,
    event.id,
    status,
    error,
  ]);
}

type StoreResult = {
  outcome: 'applied' | 'ignored' | 'rejected' | 'orphaned' | 'duplicate';
  applied: StoredEvent[];
};

async function storeEvent(client: PoolClient, network: string, event: RawEvent): Promise<StoreResult> {
  let topic = '';
  let decoded: DecodedEvent | null = null;
  let error: string | null = null;

  const ignored = ignoreReason(event);

  try {
    topic = decodeTopic(event) ?? '';
    if (!ignored) decoded = decodeEvent(event);
  } catch (err) {
    if (!(err instanceof EventDecodeError)) throw err;
    if (!ignored) error = err.message;
  }

  const status = error ? 'rejected' : decoded ? 'applied' : 'ignored';
  const { toid, txOrder, opOrder, eventIndex } = parseEventId(event.id);
  // contract_events is range-partitioned on ledger, so its key is (ledger, id).
  // The id encodes the ledger, which makes that as unique as the id alone.
  const inserted = await client.query(
    `INSERT INTO contract_events
       (id, ledger, ledger_closed_at, tx_hash, contract_id, topic, topic_xdr, value_xdr, data, status, error,
        toid, tx_order, op_order, event_index)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
     ON CONFLICT (ledger, id) DO NOTHING
     RETURNING id`,
    [
      event.id,
      event.ledger,
      event.ledgerClosedAt,
      event.txHash,
      event.contractId,
      topic,
      event.topic,
      event.value,
      decoded ? JSON.stringify(decoded) : null,
      status,
      error ?? ignored,
      toid,
      txOrder,
      opOrder,
      eventIndex,
    ]
  );
  if (inserted.rowCount === 0) return { outcome: 'duplicate', applied: [] };
  if (!decoded) {
    if (error) logger.warn('Rejected malformed contract event', { id: event.id, topic, error });
    return { outcome: error ? 'rejected' : 'ignored', applied: [] };
  }

  const stored: StoredEvent = { ...event, decoded };
  const result = await applyInSavepoint(client, network, stored);
  if (result.outcome !== 'applied') {
    await setEventStatus(client, stored, result.outcome, result.error);
  }
  if (result.outcome === 'orphaned') {
    logger.warn('Contract event has no row to update yet; stored as orphaned', { id: event.id, topic });
  }
  return { outcome: result.outcome, applied: result.applied };
}

/**
 * Insert one outbox row per subscriber for an applied event. Runs inside the
 * page transaction, so a rolled-back page leaves no rows and a committed page
 * always has them (crash-safe delivery on restart). ON CONFLICT keeps replays
 * idempotent.
 */
async function enqueueOutbox(client: PoolClient, stored: StoredEvent): Promise<void> {
  const payload = JSON.stringify({
    id: stored.id,
    ledger: stored.ledger,
    ledgerClosedAt: stored.ledgerClosedAt,
    txHash: stored.txHash,
    contractId: stored.contractId,
    topic: stored.decoded.topic,
    event: stored.decoded,
  });
  for (const subscriber of OUTBOX_SUBSCRIBERS) {
    await client.query(
      `INSERT INTO outbox (idempotency_key, event_id, subscriber, payload)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [outboxIdempotencyKey(stored.id, subscriber), stored.id, subscriber, payload]
    );
  }
}

/** Contracts whose events are indexed; events of any other contract are dropped. */
function indexedContracts(config: Pick<IndexerConfig, 'contractId' | 'contractIds'>): string[] {
  return config.contractIds?.length ? config.contractIds : [config.contractId];
}

/**
 * Persist one getEvents page and advance the cursor in a single transaction,
 * recording what happened to each event in `contract_events.status`. Events
 * already stored (same RPC event id) are skipped, so replaying a page after a
 * crash or a manual cursor rewind is safe.
 */
export async function processPage(
  db: Db,
  contractId: string | readonly string[],
  page: GetEventsResult,
  options: PageOptions = {}
): Promise<PageResult> {
  const contracts = new Set(typeof contractId === 'string' ? [contractId] : contractId);
  return runWithContext({ pageId: page.cursor, cursor: page.cursor }, () =>
    processPageInContext(db, contracts, page, options)
  );
}

async function processPageInContext(
  db: Db,
  contracts: ReadonlySet<string>,
  page: GetEventsResult,
  options: PageOptions
): Promise<PageResult> {
  const result: PageResult = { applied: 0, ignored: 0, rejected: 0, duplicates: 0, orphaned: 0 };
  const events = page.events.filter((event) => contracts.has(event.contractId));
  const cacheKeys = new Set<string>();
  const appliedCids = new Set<string>();
  const client = await db.connect();
  let failure: Error | undefined;

  try {
    await client.query('BEGIN');
    // The paging cursor encodes how far the RPC scanned (the chain tip for a
    // partial page), which is further than the last event's ledger.
    const lastLedger = scannedLedger(page);
    // Partitions come first: creating one locks the parent table, which could
    // deadlock with another page once this transaction holds row locks.
    const starts = new Set(events.map((event) => event.ledger - (event.ledger % PARTITION_LEDGER_SPAN)));
    for (const start of [...starts].sort((a, b) => a - b)) await ensurePartitions(client, start, 0);
    await ensurePartitions(client, Math.max(lastLedger, page.latestLedger));

    for (const event of events) {
      const { outcome, applied } = await storeEvent(client, options.network ?? '', event);
      if (outcome === 'duplicate') result.duplicates++;
      else result[outcome]++;
      for (const { decoded } of applied) {
        for (const key of cacheTagsFor(decoded)) cacheKeys.add(key);
        if (decoded.topic === 'port_mint' || decoded.topic === 'port_upd') appliedCids.add(decoded.ipfsCid);
      }
    }
    // Checked before COMMIT, so a page that trips it leaves no trace.
    if (options.maxRejectionRate !== undefined) assertRejectionRate(result, options);

    await writeState(client, {
      [STATE.cursor]: page.cursor,
      [STATE.startLedger]: null,
      [STATE.lastLedger]: String(lastLedger),
      ...(page.events.length ? { [STATE.lastEventId]: page.events[page.events.length - 1].id } : {}),
      ...(digest ? { [STATE.ledgerDigest]: JSON.stringify(digest) } : {}),
      // Stamped with the database clock inside this transaction (see writeState).
      [STATE.lastSuccessAt]: 'now',
      [STATE.status]: 'ok',
      [STATE.lastError]: null,
    });
    // Postgres delivers NOTIFY only on commit, so a rolled-back page emits
    // nothing. Exactly one notification is sent per committed page.
    await client.query('SELECT pg_notify($1, $2)', [
      INDEXED_CHANNEL,
      buildIndexedNotification(lastLedger, cacheKeys),
    ]);
    await client.query('COMMIT');
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    // A failed transaction may have left the connection unusable: drop it.
    client.release(failure);
  }

  if (cacheKeys.size > 0) await purgeCache(options.purger ?? noopCachePurger, [...cacheKeys]);
  for (const cid of options.onCidApplied ? appliedCids : []) {
    try {
      await options.onCidApplied?.(cid);
    } catch (err) {
      logger.warn('Immediate IPFS reconciliation failed', {
        cid,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

/**
 * Purge the given surrogate keys, best-effort: failures are logged and never
 * propagate, so a broken CDN can't stall the cursor or mark the page failed.
 */
export async function purgeCache(purger: CachePurger, keys: string[]): Promise<void> {
  try {
    await purger.purge(keys);
  } catch (err) {
    logger.warn('Cache purge failed', { keys, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Advisory lock key held by the indexer process and by `retry-rejected`, so the
 * two never write the read model at the same time.
 */
export const INDEXER_LOCK_KEY = 0x1d1e7e5;

/** Take the indexer lock for the rest of the session; false when it is held elsewhere. */
export async function tryLockIndexer(client: Pick<PoolClient, 'query'>): Promise<boolean> {
  const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
    INDEXER_LOCK_KEY,
  ]);
  return rows[0]?.locked === true;
}

export async function unlockIndexer(client: Pick<PoolClient, 'query'>): Promise<void> {
  await client.query('SELECT pg_advisory_unlock($1)', [INDEXER_LOCK_KEY]);
}

export type RetryOptions = {
  /** Only retry events whose decoded topic is this one. */
  topic?: string;
  /** Only retry events at or after this ledger. */
  sinceLedger?: number;
  /** Report what would change without writing anything. */
  dryRun?: boolean;
  /** Network recorded with the rows written (see IndexerConfig.network). */
  network?: string;
};

export type RetryOutcome = 'applied' | 'ignored' | 'rejected' | 'orphaned';

export type RetryResult = Record<RetryOutcome, number> & {
  scanned: number;
  changes: { id: string; topic: string; outcome: RetryOutcome; error: string | null }[];
};

/**
 * Re-decode stored rejected events from their raw XDR and apply the ones that
 * now decode, in ledger/TOID order. Each event is applied under a savepoint so
 * a single failure doesn't abort the batch. Idempotent: events that still fail
 * to decode stay rejected, and applied events are no longer selected.
 */
export async function retryRejected(db: Db, options: RetryOptions = {}): Promise<RetryResult> {
  const result: RetryResult = { scanned: 0, applied: 0, ignored: 0, rejected: 0, orphaned: 0, changes: [] };
  const client = await db.connect();
  let locked = false;

  try {
    locked = await tryLockIndexer(client);
    if (!locked) {
      throw new Error(
        'The indexer is running (advisory lock held); stop it before retrying rejected events.'
      );
    }
    await client.query('BEGIN');
    const { rows } = await client.query<{
      id: string;
      ledger: number;
      ledger_closed_at: Date;
      tx_hash: string;
      contract_id: string;
      topic: string;
      topic_xdr: string[];
      value_xdr: string;
    }>(
      `SELECT id, ledger, ledger_closed_at, tx_hash, contract_id, topic, topic_xdr, value_xdr
         FROM contract_events
        WHERE status = 'rejected'
          AND ($1::text IS NULL OR topic = $1)
          AND ($2::int IS NULL OR ledger >= $2)
        ORDER BY ledger, id COLLATE "C"`,
      [options.topic ?? null, options.sinceLedger ?? null]
    );

    for (const row of rows) {
      result.scanned++;
      let decoded: DecodedEvent | null = null;
      let outcome: RetryOutcome = 'ignored';
      let error: string | null = null;
      try {
        decoded = decodeEvent({ topic: row.topic_xdr, value: row.value_xdr });
      } catch (err) {
        if (!(err instanceof EventDecodeError)) throw err;
        outcome = 'rejected';
        error = err.message;
      }
      if (decoded) {
        ({ outcome, error } = await applyInSavepoint(client, options.network ?? '', {
          id: row.id,
          ledger: row.ledger,
          ledgerClosedAt: new Date(row.ledger_closed_at).toISOString(),
          txHash: row.tx_hash,
          contractId: row.contract_id,
          decoded,
        }));
      }
      result[outcome]++;
      result.changes.push({ id: row.id, topic: row.topic, outcome, error });
      await client.query(
        `UPDATE contract_events
            SET status = $3, data = $4, error = $5, retry_count = retry_count + 1, last_retry_at = NOW()
          WHERE ledger = $1 AND id = $2`,
        [row.ledger, row.id, outcome, decoded ? JSON.stringify(decoded) : null, error]
      );
    }

    // A dry run does the same work, so what it reports is what would happen.
    await client.query(options.dryRun ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    if (locked) await unlockIndexer(client).catch(() => undefined);
    client.release();
  }
}

/** Used by the poll loop when `maxRejectionRate` is not configured. */
export const DEFAULT_MAX_REJECTION_RATE = 0.5;

/**
 * Rejection-rate circuit breaker: a page where more than `maxRejectionRate` of
 * the known (non-duplicate) events were rejected means the event schema probably
 * changed, so the page is rolled back and the cursor stays put.
 */
export function assertRejectionRate(
  result: PageResult,
  config: Pick<IndexerConfig, 'maxRejectionRate' | 'minRejectionSample'>
): void {
  const maxRate = config.maxRejectionRate ?? DEFAULT_MAX_REJECTION_RATE;
  if (maxRate >= 1) return;
  const known = result.applied + result.orphaned + result.rejected;
  if (known < (config.minRejectionSample ?? 1)) return;
  if (result.rejected / known > maxRate) {
    throw new RejectionRateError(result.rejected, known, maxRate);
  }
}

/**
 * Compare the contract's current WASM hash with the stored one. A change is
 * persisted in `indexer_state`; when the policy is `halt` (or the new hash is
 * not allow-listed) a WasmUpgradeError is thrown so the cursor does not move.
 */
export async function checkWasmHash(deps: IndexerDependencies): Promise<void> {
  // Event-only sources (tests, some gateways) can't answer this; skip the check.
  const { getContractInstance } = deps.rpc;
  if (!getContractInstance) return;
  const { wasmHash, lastModifiedLedger } = await getContractInstance.call(
    deps.rpc,
    deps.config.contractId,
    deps.signal
  );
  if (!wasmHash) return;

  const state = await readState(deps.db);
  const previous = state[STATE.wasmHash] ?? null;
  if (previous === wasmHash) return;

  const allowList = (deps.config.wasmAllowList ?? []).map((hash) => hash.toLowerCase());
  const allowListed = allowList.length === 0 || allowList.includes(wasmHash.toLowerCase());
  const policy = deps.config.onWasmUpgrade ?? 'halt';
  const upgrade = {
    previousHash: previous,
    currentHash: wasmHash,
    allowListed,
    lastModifiedLedger,
    at: new Date().toISOString(),
  };

  await writeState(deps.db, {
    [STATE.wasmHash]: wasmHash,
    [STATE.wasmUpgrade]: JSON.stringify(upgrade),
  });

  if (previous === null) {
    logger.info('Recorded contract WASM hash', { wasmHash, allowListed });
    return;
  }

  logger.warn('Contract WASM hash changed', upgrade);
  if (policy === 'halt' || !allowListed) {
    const err = new WasmUpgradeError(previous, wasmHash, allowListed);
    await writeState(deps.db, { [STATE.status]: 'wasm_upgrade', [STATE.lastError]: err.message });
    throw err;
  }
}

type NextRequest = {
  params: GetEventsParams;
  /** True when the start point came from config on an empty database, not from indexed state. */
  fromConfig: boolean;
};

async function nextRequest(
  deps: IndexerDependencies,
  state: Partial<Record<string, string>>
): Promise<NextRequest> {
  const { contractId, startLedgers, pageLimit: limit } = deps.config;
  const ids = indexedContracts(deps.config);
  const filter = ids.length > 1 ? { contractIds: ids } : { contractId: ids[0] ?? contractId };
  const configuredStarts = ids.map((id) => startLedgers?.[id] ?? 0).filter((ledger) => ledger > 0);
  const firstStartLedger = configuredStarts.length > 0 ? Math.min(...configuredStarts) : undefined;

  const cursor = state[STATE.cursor];
  if (cursor && isValidCursor(cursor)) {
    return { params: { ...filter, limit, cursor }, fromConfig: false };
  }
  if (cursor) {
    // A corrupt cursor would make every getEvents call fail, so recover instead:
    // resume from the last ledger we scanned (replaying it is safe) or, failing
    // that, halt and ask an operator to reset the cursor.
    const lastLedger = Number(state[STATE.lastLedger]);
    if (!Number.isInteger(lastLedger) || lastLedger <= 0) {
      const err = new CursorInvalidError(cursor);
      await writeState(deps.db, { [STATE.status]: 'cursor_invalid', [STATE.lastError]: err.message });
      throw err;
    }
    logger.warn(
      'Saved cursor is invalid; recovering from last_ledger. Run `npm run indexer -- reset-cursor <ledger>` ' +
        'if this repeats.',
      { cursor, resumeAt: lastLedger }
    );
    await writeState(deps.db, {
      [STATE.cursor]: null,
      [STATE.cursorRecovered]: JSON.stringify({
        invalidCursor: cursor,
        resumedAt: lastLedger,
        at: new Date().toISOString(),
      }),
    });
    return { params: { ...filter, limit, startLedger: lastLedger }, fromConfig: false };
  }

  const fromState = Number(state[STATE.startLedger]);
  if (fromState > 0) return { params: { ...filter, limit, startLedger: fromState }, fromConfig: false };
  if (deps.config.startLedger || firstStartLedger) {
    const startLedger = firstStartLedger ?? deps.config.startLedger ?? 0;
    return { params: { ...filter, limit, startLedger }, fromConfig: true };
  }

  const { oldestLedger } = await deps.rpc.getHealth(deps.signal);
  logger.warn(
    'No saved cursor and INDEXER_START_LEDGER is unset; starting at the oldest ledger the RPC retains. ' +
      'Events before it are not indexed.',
    { startLedger: oldestLedger }
  );
  return { params: { ...filter, limit, startLedger: oldestLedger }, fromConfig: true };
}

function requestedLedger(params: GetEventsParams): number {
  return params.cursor !== undefined ? ledgerFromCursor(params.cursor) : (params.startLedger ?? 0);
}

async function fetchPage(deps: IndexerDependencies, request: NextRequest): Promise<GetEventsResult> {
  try {
    return await deps.rpc.getEvents(request.params, deps.signal);
  } catch (err) {
    if (!(err instanceof LedgerRangeError)) throw err;
    const requested = requestedLedger(request.params);
    if (requested >= err.oldestLedger) throw err;
    const gap = new RetentionGapError(requested, err.oldestLedger);
    if (deps.config.onRetentionGap === 'halt' && !request.fromConfig) {
      await writeState(deps.db, { [STATE.status]: 'retention_gap', [STATE.lastError]: gap.message });
      throw gap;
    }
    logger.warn(
      request.fromConfig
        ? 'INDEXER_START_LEDGER is older than the RPC retains; starting at the oldest retained ledger'
        : 'Retention gap: skipping to the oldest retained ledger (INDEXER_ON_RETENTION_GAP=skip)',
      { missedFrom: requested, resumeAt: err.oldestLedger }
    );
    return resumeAfterGap(
      deps,
      request.params,
      requested,
      err.oldestLedger,
      request.fromConfig ? 'config' : 'retention'
    );
  }
}

/**
 * Resume after a retention gap at the oldest ledger the RPC still retains.
 *
 * `oldestLedger` is inclusive: `getEvents` with `startLedger = oldestLedger`
 * returns events in that ledger, so resuming at `oldestLedger + 1` would drop
 * them. The window moves forward while we retry, so a resume attempt can itself
 * fall out of range; retry from the new oldest ledger, bounded by
 * `maxGapResumeAttempts`.
 */
async function resumeAfterGap(
  deps: IndexerDependencies,
  params: GetEventsParams,
  requested: number,
  oldestLedger: number,
  reason: GapReason
): Promise<GetEventsResult> {
  const maxAttempts = Math.max(1, deps.config.maxGapResumeAttempts ?? 5);
  let resumeAt = oldestLedger;

  for (let attempt = 1; ; attempt++) {
    try {
      const { cursor: _cursor, ...rest } = params;
      const page = await deps.rpc.getEvents({ ...rest, startLedger: resumeAt }, deps.signal);
      await recordGap(deps.db, {
        reason,
        missedFrom: requested,
        missedTo: resumeAt - 1,
        resumedAt: resumeAt,
      });
      return page;
    } catch (err) {
      if (!(err instanceof LedgerRangeError) || resumeAt >= err.oldestLedger) throw err;
      if (attempt >= maxAttempts) {
        throw new RetentionGapError(requested, err.oldestLedger);
      }
      logger.warn('Retention window moved while resuming; retrying from the new oldest ledger', {
        attempt,
        maxAttempts,
        resumeAt,
        oldestLedger: err.oldestLedger,
      });
      resumeAt = err.oldestLedger;
    }
  }
}

/**
 * Fetch and persist one page. Returns the number of events in the page so the
 * caller can keep paging while it is full, and how far behind the tip it is.
 */
export async function pollOnce(
  deps: IndexerDependencies
): Promise<{ events: number; result: PageResult; lag: ChainLag }> {
  const state = await readState(deps.db);
  const request = await nextRequest(deps, state);
  const page = await checkContinuity(deps, request.params, await fetchPage(deps, request), state);

  const { network, maxRejectionRate, minRejectionSample } = deps.config;
  const result = await withDbRetry(() =>
    processPage(deps.db, indexedContracts(deps.config), page, {
      ...(network === undefined ? {} : { network }),
      maxRejectionRate: maxRejectionRate ?? DEFAULT_MAX_REJECTION_RATE,
      ...(minRejectionSample === undefined ? {} : { minRejectionSample }),
      ...(deps.onCidApplied ? { onCidApplied: deps.onCidApplied } : {}),
      ...(deps.purger ? { purger: deps.purger } : {}),
    })
  );
  const scanned = scannedLedger(page);
  if (page.events.length > 0) logger.info('Indexed events', { ...result, lastLedger: scanned });
  deps.observer?.pageIndexed?.(scanned);
  return {
    events: page.events.length,
    result,
    lag: {
      lagLedgers: Math.max(0, page.latestLedger - scanned),
      latestLedger: page.latestLedger,
      scannedLedger: scanned,
    },
  };
}

export type RunningIndexer = {
  /** Stop polling; resolves to true once any in-flight poll has finished, false when it was abandoned. */
  stop: () => Promise<boolean>;
};

/** A row of the `transactions` table. */
export type EnrichedTransaction = {
  hash: string;
  ledger: number | null;
  sourceAccount: string | null;
  feeCharged: string | null;
  maxFee: string | null;
  memoType: string | null;
  memo: string | null;
  successful: boolean | null;
  feeBump: boolean;
  muxedSource: string | null;
  envelopeXdr: string | null;
};

/**
 * Decode a getTransaction result into the columns of the `transactions` table.
 * Handles fee-bump envelopes (the inner transaction is the one that ran) and
 * muxed sources (the underlying G... account is stored, the M... address kept
 * alongside). Throws when the envelope XDR can't be parsed.
 */
export function decodeTransaction(hash: string, tx: GetTransactionResult): EnrichedTransaction {
  const base: EnrichedTransaction = {
    hash,
    ledger: tx.ledger ?? null,
    sourceAccount: null,
    feeCharged: null,
    maxFee: null,
    memoType: null,
    memo: null,
    successful: tx.status === 'SUCCESS' ? true : tx.status === 'FAILED' ? false : null,
    feeBump: false,
    muxedSource: null,
    envelopeXdr: tx.envelopeXdr ?? null,
  };
  if (!tx.envelopeXdr) return base;

  // The passphrase only matters for hashing, which isn't needed here.
  const envelope = TransactionBuilder.fromXDR(tx.envelopeXdr, Networks.PUBLIC);
  const feeBump = envelope instanceof FeeBumpTransaction;
  const inner = feeBump ? envelope.innerTransaction : envelope;
  const muxed = inner.source.startsWith('M') ? inner.source : null;
  const memo = inner.memo.value;

  return {
    ...base,
    sourceAccount: muxed ? MuxedAccount.fromAddress(muxed, '0').baseAccount().accountId() : inner.source,
    feeCharged: tx.resultXdr
      ? xdr.TransactionResult.fromXDR(tx.resultXdr, 'base64').feeCharged().toString()
      : null,
    maxFee: envelope.fee,
    memoType: inner.memo.type,
    memo: Buffer.isBuffer(memo) ? memo.toString('hex') : (memo ?? null),
    feeBump,
    muxedSource: muxed,
  };
}

/**
 * Enrich up to `enrichBatchSize` transactions whose hash appears in
 * contract_events but has no `transactions` row yet. The enrichment cursor is
 * the last tx_hash processed, so a restart resumes where it stopped.
 */
export async function enrichOnce(deps: IndexerDependencies): Promise<number> {
  const { db, rpc } = deps;
  if (!rpc.getTransaction) return 0;
  const limit = deps.config.enrichBatchSize ?? 50;
  const state = await readState(db);
  const cursor = state[STATE.enrichCursor] ?? '';

  const { rows } = await db.query<{ tx_hash: string }>(
    `SELECT DISTINCT e.tx_hash
       FROM contract_events e
       LEFT JOIN transactions t ON t.hash = e.tx_hash
      WHERE t.hash IS NULL AND e.tx_hash > $1
      ORDER BY e.tx_hash
      LIMIT $2`,
    [cursor, limit]
  );
  if (rows.length === 0) return 0;

  let enriched = 0;
  for (const { tx_hash: hash } of rows) {
    try {
      const tx = await rpc.getTransaction(hash);
      const row = decodeTransaction(hash, tx);
      await db.query(
        `INSERT INTO transactions
           (hash, ledger, source_account, fee_charged, max_fee, memo_type, memo, successful,
            fee_bump, muxed_source, envelope_xdr, enriched_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
         ON CONFLICT (hash) DO UPDATE SET
           ledger = EXCLUDED.ledger,
           source_account = EXCLUDED.source_account,
           fee_charged = EXCLUDED.fee_charged,
           max_fee = EXCLUDED.max_fee,
           memo_type = EXCLUDED.memo_type,
           memo = EXCLUDED.memo,
           successful = EXCLUDED.successful,
           fee_bump = EXCLUDED.fee_bump,
           muxed_source = EXCLUDED.muxed_source,
           envelope_xdr = EXCLUDED.envelope_xdr,
           enriched_at = NOW()`,
        [
          row.hash,
          row.ledger,
          row.sourceAccount,
          row.feeCharged,
          row.maxFee,
          row.memoType,
          row.memo,
          row.successful,
          row.feeBump,
          row.muxedSource,
          row.envelopeXdr,
        ]
      );
      enriched++;
    } catch (err) {
      // A transaction outside the RPC's retention window can never be fetched;
      // record it as unknown so it is not retried forever.
      if (!(err instanceof RpcError) || err.retryable) throw err;
      logger.warn('Could not enrich transaction', {
        hash,
        error: err instanceof Error ? err.message : String(err),
      });
      await db.query(
        `INSERT INTO transactions (hash, enriched_at) VALUES ($1, NOW())
         ON CONFLICT (hash) DO NOTHING`,
        [hash]
      );
    }
    await writeState(db, { [STATE.enrichCursor]: hash });
  }

  logger.info('Enriched transactions', { enriched, scanned: rows.length });
  return enriched;
}

export function backoffDelay(
  config: Pick<IndexerConfig, 'pollIntervalMs' | 'maxBackoffMs'>,
  failures: number
): number {
  if (failures === 0) return config.pollIntervalMs;
  return Math.min(config.pollIntervalMs * 2 ** failures, config.maxBackoffMs);
}

/** Thrown when a tick exceeds `INDEXER_TICK_TIMEOUT_MS`. */
export class TickTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Indexer tick exceeded its ${timeoutMs} ms deadline`);
    this.name = 'TickTimeoutError';
  }
}

/** Default tick deadline when `tickTimeoutMs` is not configured. */
export const DEFAULT_TICK_TIMEOUT_MS = 30000;

/**
 * Run `work` with a hard deadline. On expiry the returned promise rejects with
 * a `TickTimeoutError` and `onTimeout` runs (to release the DB client); the
 * abandoned work keeps running in the background and its result is ignored.
 */
function withDeadline<T>(work: () => Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout();
      } catch {
        // releasing is best effort
      }
      reject(new TickTimeoutError(timeoutMs));
    }, timeoutMs);
    timer.unref?.();

    work().then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

export function createIndexer(baseDeps: IndexerDependencies): RunningIndexer {
  const maxPageBytes = baseDeps.config.maxPageBytes ?? DEFAULT_MAX_PAGE_BYTES;
  const deps = { ...baseDeps, rpc: withAdaptivePageLimit(baseDeps.rpc, baseDeps.db, maxPageBytes) };
  const maxPages = deps.config.maxPagesPerTick ?? 50;
  const tickTimeoutMs = deps.config.tickTimeoutMs ?? DEFAULT_TICK_TIMEOUT_MS;
  const shutdownTimeoutMs = deps.config.shutdownTimeoutMs ?? tickTimeoutMs;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let failures = 0;
  let inFlight: Promise<void> = Promise.resolve();
  let lag: ChainLag | null = null;
  /** Set when a tick was abandoned at its deadline; the next tick waits for it. */
  let abandoned: Promise<unknown> | null = null;

  const runTick = async () => {
    try {
      await withDbRetry(() => checkWasmHash(deps));
      for (let page = 0; page < maxPages && !stopped; page++) {
        const polled = await pollOnce(deps);
        lag = polled.lag;
        if (polled.events < (getEffectivePageLimit() ?? deps.config.pageLimit)) break; // caught up
      }
      failures = 0;
    } catch (err) {
      if (isAbortError(err) || stopped) return; // shutting down: no error state, no retry
      failures++;
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof FatalDbError) {
        stopped = true;
        deps.observer?.halted?.();
        logger.error('Indexer halted: fatal database error', { error: message, code: err.code });
        await writeState(deps.db, { [STATE.status]: 'fatal_db_error', [STATE.lastError]: message }).catch(
          () => undefined
        );
        return;
      }
      if (err instanceof RetentionGapError) {
        logger.error('Indexer halted: retention gap', { error: message });
      } else if (err instanceof CursorDiscontinuityError) {
        logger.error('Indexer halted: cursor discontinuity', { error: message });
        await writeState(deps.db, { [STATE.status]: 'cursor_discontinuity', [STATE.lastError]: message }).catch(
          () => undefined
        );
      } else if (err instanceof CursorInvalidError) {
        logger.error('Indexer halted: invalid cursor', { error: message });
      } else if (err instanceof WasmUpgradeError) {
        logger.error('Indexer halted: contract WASM upgraded', { error: message });
      } else {
        logger.error('Indexer poll failed', { error: message, failures });
        await writeState(deps.db, { [STATE.status]: 'error', [STATE.lastError]: message }).catch(
          () => undefined
        );
      }
    }
    // Enrichment is best-effort: a failure here never affects event indexing.
    if (deps.config.enrichTransactions !== false && !stopped) {
      try {
        await enrichOnce(deps);
      } catch (err) {
        logger.warn('Transaction enrichment failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  const tick = async () => {
    // A previous tick overran its deadline and may still hold a connection;
    // wait for it so ticks never overlap.
    if (abandoned) {
      await abandoned.catch(() => undefined);
      abandoned = null;
    }
    if (stopped) return;

    const work = runTick();
    try {
      await withDeadline(
        () => work,
        tickTimeoutMs,
        () => {
          abandoned = work;
        }
      );
    } catch (err) {
      if (!(err instanceof TickTimeoutError)) throw err;
      failures++;
      logger.error('Indexer tick timed out', { timeoutMs: tickTimeoutMs, failures });
      await writeState(deps.db, {
        [STATE.status]: 'error',
        [STATE.lastError]: err.message,
      }).catch(() => undefined);
    }
    deps.observer?.tickFinished?.();
    if (failures > 0) deps.observer?.tickFailed?.(backoffDelay(deps.config, failures));
  };

  const schedule = (delay: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = tick().then(() =>
        schedule(failures === 0 ? adaptiveDelay(deps.config, lag) : backoffDelay(deps.config, failures))
      );
    }, delay);
  };

  const onAbort = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
  deps.signal?.addEventListener('abort', onAbort, { once: true });

  logger.info('Indexer started', {
    contractId: deps.config.contractId,
    pollIntervalMs: deps.config.pollIntervalMs,
    pageLimit: deps.config.pageLimit,
    maxPagesPerTick: maxPages,
  });
  schedule(0);

  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      deps.signal?.removeEventListener('abort', onAbort);
      // A stuck tick must not block shutdown: wait at most shutdownTimeoutMs.
      let deadline: NodeJS.Timeout | undefined;
      const timedOut = await Promise.race([
        inFlight.then(() => false),
        new Promise<boolean>((resolve) => {
          deadline = setTimeout(() => resolve(true), shutdownTimeoutMs);
          deadline.unref?.();
        }),
      ]);
      if (deadline) clearTimeout(deadline);
      if (timedOut) {
        logger.warn('Indexer stop timed out; abandoning in-flight tick', {
          timeoutMs: shutdownTimeoutMs,
        });
        return false;
      }
      logger.info('Indexer stopped');
      return true;
    },
  };
}
