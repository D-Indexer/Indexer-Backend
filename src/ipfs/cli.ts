/* eslint-disable no-console */
import 'dotenv/config';
import pool from '../db/client';
import { run as runFolderctl } from '../cli/folderctl';

/**
 * @deprecated Compatibility shim for the legacy `npm run ipfs -- <command>` entrypoint.
 * Delegates to the consolidated `folderctl` CLI (`folderctl ipfs <command>`).
 * This shim will be removed in the next release.
 */
export async function run(args: string[]): Promise<number> {
  return runFolderctl(['ipfs', ...args], { pool });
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