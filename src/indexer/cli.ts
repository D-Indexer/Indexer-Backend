import 'dotenv/config';
import { getEnv } from '../config/env';
import pool from '../db/client';
import { listGaps, markGapFilled, readState, retryRejected, STATE, writeState } from './stellar';
import { projectionRegistry } from './projections';

const USAGE = `Usage:
  npm run indexer -- status                 Print indexer state as JSON
  npm run indexer -- reset-cursor <ledger>  Re-index from <ledger> (already-stored events are skipped)
  npm run indexer -- healthcheck            Exit 1 if the indexer has not succeeded recently
                                            (manual use only; containers probe the embedded
                                            /healthz and /readyz HTTP endpoints instead)
  npm run indexer -- projections list       List registered projections and their state
  npm run indexer -- projections rebuild <name>
                                            Rebuild a single projection from contract_events
  npm run indexer -- dev seed [--folders <n>] [--seed <n>]
                                            Seed a local database with synthetic data`;

export async function run(args: string[]): Promise<number> {
  const [command, arg] = args;
  switch (command) {
    case 'status': {
      const state = await readState(pool);
      const ipfs = await pool.query(
        `SELECT status, COUNT(*)::int AS count FROM ipfs_cid_status GROUP BY status`
      );
      const counts: Record<string, number> = {};
      for (const row of ipfs.rows as Array<{ status: string; count: number }>) counts[row.status] = row.count;
      console.log(JSON.stringify({ ...state, ipfs }, null, 2));
      return 0;
    }
    case 'reset-cursor': {
      const ledger = Number(arg);
      if (!Number.isInteger(ledger) || ledger <= 0) {
        console.error('reset-cursor needs a positive ledger number');
        return 2;
      }
      await writeState(pool, {
        [STATE.cursor]: null,
        [STATE.startLedger]: String(ledger),
        [STATE.status]: 'ok',
        [STATE.lastError]: null,
        [STATE.cursorRecovered]: null,
      });
      console.log(`Cursor cleared; the indexer will resume from ledger ${ledger} on its next poll.`);
      return 0;
    }
    case 'retry-rejected': {
      const options = parseRetryArgs(args.slice(1));
      if (!options) {
        console.error('retry-rejected: invalid arguments');
        console.error(USAGE);
        return 2;
      }
      const result = await retryRejected(pool, options);
      console.log(JSON.stringify(result, null, 2));
      if (options.dryRun) console.log('Dry run: no changes were written.');
      return 0;
    }
    case 'gaps': {
      const rest = args.slice(1);
      if (rest.length > 1 || (rest.length === 1 && rest[0] !== '--open')) {
        console.error('gaps: invalid arguments');
        console.error(USAGE);
        return 2;
      }
      const rows = await listGaps(pool, { openOnly: rest[0] === '--open' });
      console.log(JSON.stringify(rows, null, 2));
      return 0;
    }
    case 'fill-gap': {
      const id = Number(arg);
      if (!Number.isInteger(id) || id <= 0) {
        console.error('fill-gap needs a positive gap id');
        return 2;
      }
      if (!(await markGapFilled(pool, id))) {
        console.error(`fill-gap: no gap with id ${id}`);
        return 1;
      }
      console.log(`Gap ${id} marked filled.`);
      return 0;
    }
    case 'healthcheck': {
      const state = await readState(pool);
      const { stale } = await readStaleness(pool, getEnv().INDEXER_STALE_AFTER_MS);
      if (stale) console.error(`indexer unhealthy: ${JSON.stringify(state)}`);
      return stale ? 1 : 0;
    }
    case 'orphans': {
      const { rows } = await pool.query(
        `SELECT id, ledger, ledger_closed_at, tx_hash, topic, data, indexed_at
           FROM contract_events WHERE status = 'orphaned' ORDER BY ledger, id`
      );
      console.log(JSON.stringify(rows, null, 2));
      return 0;
    }
    case 'projections': {
      const [sub, name, ...extra] = args.slice(1);
      if (sub === 'list') {
        if (name !== undefined) {
          console.error('projections list: unexpected arguments');
          console.error(USAGE);
          return 2;
        }
        const { rows } = await pool.query(
          `SELECT name, last_event_id, last_ledger, updated_at FROM projection_state ORDER BY name`
        );
        const byName = new Map<string, Record<string, unknown>>();
        for (const row of rows as Array<Record<string, unknown>>) byName.set(String(row.name), row);
        const out = projectionRegistry.list().map((projection) => ({
          name: projection.name,
          topics: projection.topics,
          state: byName.get(projection.name) ?? null,
        }));
        console.log(JSON.stringify(out, null, 2));
        return 0;
      }
      if (sub === 'rebuild') {
        if (!name || extra.length > 0) {
          console.error('projections rebuild needs exactly one projection name');
          console.error(USAGE);
          return 2;
        }
        if (!projectionRegistry.has(name)) {
          console.error(`projections rebuild: unknown projection "${name}"`);
          console.error(`Known projections: ${projectionRegistry.list().map((p) => p.name).join(', ')}`);
          return 2;
        }
        try {
          const replayed = await projectionRegistry.rebuild(pool, name);
          console.log(`Rebuilt projection "${name}" (${replayed} events replayed).`);
          return 0;
        } catch (err) {
          console.error(`projections rebuild failed: ${err instanceof Error ? err.message : String(err)}`);
          return 1;
        }
      }
      console.error('projections: expected "list" or "rebuild <name>"');
      console.error(USAGE);
      return 2;
    }
    case 'dev': {
      const [sub, ...rest] = args.slice(1);
      if (sub !== 'seed') {
        console.error('dev: expected "seed"');
        console.error(USAGE);
        return 2;
      }
      const options = parseSeedArgs(rest);
      if (!options) {
        console.error('dev seed: invalid arguments');
        console.error(USAGE);
        return 2;
      }
      try {
        const { runDevSeed } = await import('../cli/dev');
        const result = await runDevSeed(pool, options);
        console.log(JSON.stringify(result, null, 2));
        return 0;
      } catch (err) {
        console.error(`dev seed failed: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
    default:
      console.error(USAGE);
      return 2;
  }
}

function parseSeedArgs(args: string[]): { folders: number; seed: number } | null {
  let folders = 1000;
  let seed = 42;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--folders' || arg === '--seed') {
      const value = args[i + 1];
      if (value === undefined) return null;
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0) return null;
      if (arg === '--folders') folders = parsed;
      else seed = parsed;
      i += 1;
    } else {
      return null;
    }
  }
  if (folders <= 0) return null;
  return { folders, seed };
}

if (require.main === module) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
