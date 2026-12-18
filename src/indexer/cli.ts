import 'dotenv/config';
import pool from '../db/client';
import { runFolderctl } from '../cli/folderctl';

const USAGE = `Usage:
  npm run indexer -- status                 Print indexer state as JSON
  npm run indexer -- reset-cursor <ledger>  Re-index from <ledger> (already-stored events are skipped)
  npm run indexer -- healthcheck            Exit 1 if the indexer has not succeeded recently
                                            (manual use only; containers probe the embedded
                                            /healthz and /readyz HTTP endpoints instead)`;

/**
 * Compatibility shim: the indexer commands now live in `folderctl indexer <command>`.
 * Kept for one release so existing scripts and docs keep working.
 */
export async function run(args: string[]): Promise<number> {
  return runFolderctl(['indexer', ...args]);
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
