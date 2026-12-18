import { Pool } from 'pg';
import { runFolderctl } from './folderctl';

/**
 * Compatibility shim for the legacy `flags` entrypoint.
 *
 * All flag commands now live in the `folderctl flags` group; this module
 * forwards argv to the unified CLI so existing scripts keep working for one
 * release. Prefer `folderctl flags <command>` in new automation.
 */
export async function run(argv: string[], pool: Pool): Promise<number> {
  return runFolderctl(['flags', ...argv], { pool });
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    // eslint-disable-next-line no-console
    console.error('DATABASE_URL is required');
    process.exit(78);
  }

  const pool = new Pool({ connectionString });
  try {
    const code = await run(process.argv.slice(2), pool);
    process.exitCode = code;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
}