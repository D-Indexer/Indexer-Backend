import type { PoolClient } from 'pg';
import { decodeEvent, decodeTopic, EventDecodeError } from './decode';
import { applyEvent } from './handlers';
import type { RawEvent } from './rpc';
import {
  classifyDbError,
  ensurePartitions,
  isDeterministicDbError,
  STATE,
  writeState,
  type Db,
} from './stellar';
import { loadSchemaSql } from '../db/migrate';
import { logger } from '../utils/logger';

const SCHEMA_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED_SCHEMAS = new Set(['pg_catalog', 'pg_toast', 'information_schema']);

/** Validate a Postgres schema identifier to prevent SQL injection. */
export function validateSchemaName(name: string): string {
  const trimmed = name.trim();
  if (!SCHEMA_NAME_RE.test(trimmed) || trimmed.startsWith('pg_') || RESERVED_SCHEMAS.has(trimmed)) {
    throw new Error(
      `Invalid schema name "${name}". Must match ${SCHEMA_NAME_RE.source} and not be a reserved PostgreSQL schema.`
    );
  }
  return trimmed;
}

export interface RebuildProgress {
  phase: 'init' | 'replay' | 'catchup' | 'swap' | 'done';
  replayed: number;
  applied: number;
  rejected: number;
  ignored: number;
  lastLedger: number;
  lagLedgers: number;
}

export interface RebuildOptions {
  /** Target schema to build the new read model into. */
  targetSchema: string;
  /** Source schema holding the live `contract_events` table. Defaults to `'public'`. */
  sourceSchema?: string;
  /** Number of `contract_events` rows to replay per batch. Defaults to 500. */
  batchSize?: number;
  /** Catch-up threshold K in ledgers before attempting the final atomic swap. Defaults to 10. */
  catchUpThresholdLedgers?: number;
  /** Maximum catch-up passes before proceeding to the locked tail swap. Defaults to 20. */
  maxCatchUpPasses?: number;
  /** Hours to retain the previous schema for rollback. Defaults to 24. */
  rollbackTtlHours?: number;
  /** Whether to atomically swap the rebuilt schema into place. Defaults to true. */
  swap?: boolean;
  /** Optional DDL override (defaults to `loadSchemaSql()`). */
  schemaSql?: string;
  /** Optional progress callback invoked after each batch / phase. */
  onProgress?: (progress: RebuildProgress) => void;
}

export interface RebuildResult {
  targetSchema: string;
  previousSchema: string | null;
  rollbackExpiresAt: string | null;
  replayed: number;
  applied: number;
  rejected: number;
  ignored: number;
  lastLedger: number;
  swapped: boolean;
}

export interface RollbackOptions {
  /** Backup schema name created during a previous rebuild swap. */
  fromSchema: string;
  /** Active schema to restore into. Defaults to `'public'`. */
  activeSchema?: string;
}

export interface RollbackResult {
  restoredSchema: string;
  archivedSchema: string;
}

interface StoredEventRow {
  id: string;
  ledger: number;
  ledger_closed_at: string | Date;
  tx_hash: string;
  contract_id: string;
  topic_xdr: string[];
  value_xdr: string;
}

function rowToRawEvent(row: StoredEventRow): RawEvent {
  const closedAt =
    row.ledger_closed_at instanceof Date
      ? row.ledger_closed_at.toISOString()
      : String(row.ledger_closed_at);
  return {
    id: row.id,
    ledger: Number(row.ledger),
    ledgerClosedAt: closedAt,
    txHash: row.tx_hash,
    contractId: row.contract_id,
    topic: Array.isArray(row.topic_xdr) ? row.topic_xdr : [],
    value: row.value_xdr,
  };
}

function formatSchemaTimestamp(now = new Date()): string {
  return now.toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
}

async function replayBatchIntoTarget(
  client: PoolClient,
  sourceSchema: string,
  targetSchema: string,
  afterLedger: number,
  afterId: string,
  batchSize: number
): Promise<{
  count: number;
  applied: number;
  rejected: number;
  ignored: number;
  lastLedger: number;
  lastId: string;
}> {
  const { rows } = await client.query<StoredEventRow>(
    `SELECT id, ledger, ledger_closed_at, tx_hash, contract_id, topic_xdr, value_xdr
       FROM ${sourceSchema}.contract_events
      WHERE (ledger > $1) OR (ledger = $1 AND id > $2)
      ORDER BY ledger ASC, id ASC
      LIMIT $3`,
    [afterLedger, afterId, batchSize]
  );

  if (rows.length === 0) {
    return { count: 0, applied: 0, rejected: 0, ignored: 0, lastLedger: afterLedger, lastId: afterId };
  }

  let applied = 0;
  let rejected = 0;
  let ignored = 0;
  let lastLedger = afterLedger;
  let lastId = afterId;

  await client.query(`SET LOCAL search_path TO ${targetSchema}`);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const event = rowToRawEvent(row);
    lastLedger = event.ledger;
    lastId = event.id;

    let topic = '';
    let decoded = null;
    let decodeError: string | null = null;

    try {
      topic = decodeTopic(event) ?? '';
      decoded = decodeEvent(event);
    } catch (err) {
      if (!(err instanceof EventDecodeError)) throw err;
      decodeError = err.message;
    }

    const initialStatus = decodeError ? 'rejected' : decoded ? 'applied' : 'ignored';
    await client.query(
      `INSERT INTO ${targetSchema}.contract_events
         (id, ledger, ledger_closed_at, tx_hash, contract_id, topic, topic_xdr, value_xdr, data, status, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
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
        initialStatus,
        decodeError,
      ]
    );

    if (!decoded) {
      if (decodeError) rejected++;
      else ignored++;
      continue;
    }

    const savepoint = `rebuild_event_${i}`;
    await client.query(`SAVEPOINT ${savepoint}`);
    try {
      await applyEvent(client, decoded, new Date(event.ledgerClosedAt));
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      applied++;
    } catch (err) {
      if (!isDeterministicDbError(err)) throw err;
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      const sqlstate = (err as { code?: string })?.code ?? 'UNKNOWN';
      const message = `[${sqlstate}] ${err instanceof Error ? err.message : String(err)}`;
      await client.query(
        `UPDATE ${targetSchema}.contract_events SET status = 'rejected', error = $2 WHERE id = $1`,
        [event.id, message]
      );
      rejected++;
    }
  }

  return { count: rows.length, applied, rejected, ignored, lastLedger, lastId };
}

async function getMaxLedger(db: Db, schema: string): Promise<number> {
  const { rows } = await db.query<{ max_ledger: string | null }>(
    `SELECT MAX(ledger)::text AS max_ledger FROM ${schema}.contract_events`
  );
  const raw = rows[0]?.max_ledger;
  return raw ? Number(raw) : 0;
}

/**
 * Rebuild the read model in a background schema by replaying stored raw XDR
 * events from `sourceSchema.contract_events` (no RPC calls required), catch up
 * to within `catchUpThresholdLedgers` of the live indexer, apply the final tail
 * under a brief lock, and atomically swap schemas via `ALTER SCHEMA ... RENAME`.
 */
export async function rebuildReadModel(db: Db, options: RebuildOptions): Promise<RebuildResult> {
  const targetSchema = validateSchemaName(options.targetSchema);
  const sourceSchema = validateSchemaName(options.sourceSchema ?? 'public');
  if (targetSchema === sourceSchema) {
    throw new Error(`targetSchema ("${targetSchema}") must differ from sourceSchema ("${sourceSchema}").`);
  }

  const batchSize = Math.max(1, options.batchSize ?? 500);
  const catchUpThreshold = Math.max(0, options.catchUpThresholdLedgers ?? 10);
  const maxCatchUpPasses = Math.max(1, options.maxCatchUpPasses ?? 20);
  const rollbackTtlHours = Math.max(1, options.rollbackTtlHours ?? 24);
  const shouldSwap = options.swap !== false;
  const schemaSql = options.schemaSql ?? loadSchemaSql();

  const emit = (progress: RebuildProgress) => {
    options.onProgress?.(progress);
  };

  // Phase 1: Initialize target schema
  const initClient = await db.connect();
  try {
    await initClient.query('BEGIN');
    await initClient.query(`CREATE SCHEMA IF NOT EXISTS ${targetSchema}`);
    await initClient.query(`SET LOCAL search_path TO ${targetSchema}`);
    await initClient.query(schemaSql);
    const maxLedger = await getMaxLedger(initClient, sourceSchema);
    if (maxLedger > 0) {
      await ensurePartitions(initClient, maxLedger);
    }
    await initClient.query('COMMIT');
  } catch (err) {
    await initClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    initClient.release();
  }

  let replayed = 0;
  let applied = 0;
  let rejected = 0;
  let ignored = 0;
  let lastLedger = 0;
  let lastId = '';

  emit({ phase: 'init', replayed, applied, rejected, ignored, lastLedger, lagLedgers: 0 });

  // Phase 2 & 3: Replay and catch up to within K ledgers
  for (let pass = 0; pass < maxCatchUpPasses; pass++) {
    let passCount = 0;
    for (;;) {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const batch = await replayBatchIntoTarget(
          client,
          sourceSchema,
          targetSchema,
          lastLedger,
          lastId,
          batchSize
        );
        await client.query('COMMIT');

        replayed += batch.count;
        applied += batch.applied;
        rejected += batch.rejected;
        ignored += batch.ignored;
        lastLedger = batch.lastLedger;
        lastId = batch.lastId;
        passCount += batch.count;

        if (batch.count < batchSize) break;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        logger.error('Rebuild batch failed', {
          targetSchema,
          lastLedger,
          errorClass: classifyDbError(err),
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        client.release();
      }
    }

    const sourceMax = await getMaxLedger(db, sourceSchema);
    const lagLedgers = Math.max(0, sourceMax - lastLedger);
    emit({
      phase: pass === 0 ? 'replay' : 'catchup',
      replayed,
      applied,
      rejected,
      ignored,
      lastLedger,
      lagLedgers,
    });

    if (lagLedgers <= catchUpThreshold || passCount === 0) {
      break;
    }
  }

  if (!shouldSwap) {
    emit({ phase: 'done', replayed, applied, rejected, ignored, lastLedger, lagLedgers: 0 });
    return {
      targetSchema,
      previousSchema: null,
      rollbackExpiresAt: null,
      replayed,
      applied,
      rejected,
      ignored,
      lastLedger,
      swapped: false,
    };
  }

  // Phase 4: Apply final tail and atomically swap schemas in a single transaction
  const previousSchema = validateSchemaName(`${sourceSchema}_prev_${formatSchemaTimestamp()}`);
  const rollbackExpiresAt = new Date(Date.now() + rollbackTtlHours * 3600 * 1000).toISOString();

  emit({ phase: 'swap', replayed, applied, rejected, ignored, lastLedger, lagLedgers: 0 });

  const swapClient = await db.connect();
  try {
    await swapClient.query('BEGIN');
    // Pause concurrent indexer state writes during the final tail + rename.
    await swapClient.query(`LOCK TABLE ${sourceSchema}.indexer_state IN ACCESS EXCLUSIVE MODE`);

    // Drain any remaining tail events written while we were catching up.
    for (;;) {
      const tail = await replayBatchIntoTarget(
        swapClient,
        sourceSchema,
        targetSchema,
        lastLedger,
        lastId,
        batchSize
      );
      replayed += tail.count;
      applied += tail.applied;
      rejected += tail.rejected;
      ignored += tail.ignored;
      lastLedger = tail.lastLedger;
      lastId = tail.lastId;
      if (tail.count < batchSize) break;
    }

    // Copy indexer_state from source to target and record rollback metadata.
    await swapClient.query(
      `INSERT INTO ${targetSchema}.indexer_state (key, value, version, updated_at)
       SELECT key, value, version, updated_at FROM ${sourceSchema}.indexer_state
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at`
    );

    await swapClient.query(`SET LOCAL search_path TO ${targetSchema}`);
    await writeState(swapClient, {
      [STATE.lastLedger]: String(lastLedger),
      rollback_schema: previousSchema,
      rollback_expires_at: rollbackExpiresAt,
    });

    // Atomic schema swap.
    await swapClient.query(`ALTER SCHEMA ${sourceSchema} RENAME TO ${previousSchema}`);
    await swapClient.query(`ALTER SCHEMA ${targetSchema} RENAME TO ${sourceSchema}`);

    await swapClient.query('COMMIT');
  } catch (err) {
    await swapClient.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    swapClient.release();
  }

  logger.info('Read model rebuild and atomic schema swap complete', {
    sourceSchema,
    targetSchema,
    previousSchema,
    rollbackExpiresAt,
    replayed,
    applied,
    rejected,
    ignored,
    lastLedger,
  });

  emit({ phase: 'done', replayed, applied, rejected, ignored, lastLedger, lagLedgers: 0 });

  return {
    targetSchema,
    previousSchema,
    rollbackExpiresAt,
    replayed,
    applied,
    rejected,
    ignored,
    lastLedger,
    swapped: true,
  };
}

/**
 * Roll back a previously swapped schema by atomically renaming `fromSchema`
 * back to `activeSchema` (default `'public'`) in a single transaction.
 */
export async function rollbackReadModel(db: Db, options: RollbackOptions): Promise<RollbackResult> {
  const fromSchema = validateSchemaName(options.fromSchema);
  const activeSchema = validateSchemaName(options.activeSchema ?? 'public');
  if (fromSchema === activeSchema) {
    throw new Error(`fromSchema ("${fromSchema}") must differ from activeSchema ("${activeSchema}").`);
  }

  const archivedSchema = validateSchemaName(`${activeSchema}_rolled_back_${formatSchemaTimestamp()}`);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ schema_name: string }>(
      'SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1',
      [fromSchema]
    );
    if (rows.length === 0) {
      throw new Error(`Rollback schema "${fromSchema}" does not exist.`);
    }

    await client.query(`ALTER SCHEMA ${activeSchema} RENAME TO ${archivedSchema}`);
    await client.query(`ALTER SCHEMA ${fromSchema} RENAME TO ${activeSchema}`);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  logger.info('Read model rolled back', {
    restoredSchema: activeSchema,
    fromSchema,
    archivedSchema,
  });

  return { restoredSchema: activeSchema, archivedSchema };
}
