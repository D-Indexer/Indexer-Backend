import { Command } from 'commander';
import { Pool } from 'pg';
import { ModerationService, ModerationEntityType, ModerationState } from '../services/moderation.service';
import { registerModerationCommands } from './registry/moderation';

interface CliOptions {
  actor?: string;
  reason?: string;
  databaseUrl?: string;
  json?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  network?: string;
}

function getPool(options: CliOptions): Pool {
  const connectionString =
    options.databaseUrl ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    '';
  if (!connectionString) {
    throw new Error(
      'Database connection string required. Set DATABASE_URL or pass --database-url.'
    );
  }
  return new Pool({ connectionString });
}

function requireActor(options: CliOptions): string {
  const actor = options.actor || process.env.MODERATION_ACTOR;
  if (!actor || actor.trim().length === 0) {
    throw new Error('An actor is required. Pass --actor or set MODERATION_ACTOR.');
  }
  return actor.trim();
}

function requireReason(options: CliOptions): string {
  const reason = options.reason;
  if (!reason || reason.trim().length === 0) {
    throw new Error('A reason is required. Pass --reason.');
  }
  return reason.trim();
}

function parseEntityType(value: string): ModerationEntityType {
  const normalized = value.toLowerCase();
  if (
    normalized === 'folder' ||
    normalized === 'portfolio' ||
    normalized === 'template'
  ) {
    return normalized as ModerationEntityType;
  }
  throw new Error(
    `Invalid entity type "${value}". Expected one of: folder, portfolio, template.`
  );
}

async function runAction(
  action: 'hide' | 'flag' | 'unhide',
  entityTypeRaw: string,
  key: string,
  options: CliOptions
): Promise<void> {
  const entityType = parseEntityType(entityTypeRaw);
  const actor = requireActor(options);
  const pool = getPool(options);
  const service = new ModerationService(pool);

  try {
    if (action === 'unhide') {
      await service.clearModeration(entityType, key, actor, options.reason?.trim());
      // eslint-disable-next-line no-console
      console.log(`Unhid ${entityType} "${key}" (actor: ${actor}).`);
    } else {
      const reason = requireReason(options);
      const state: ModerationState = action === 'hide' ? 'hidden' : 'flagged';
      await service.setModeration(entityType, key, state, reason, actor);
      // eslint-disable-next-line no-console
      console.log(
        `Set ${entityType} "${key}" to "${state}" (actor: ${actor}, reason: ${reason}).`
      );
    }
  } finally {
    await pool.end();
  }
}

/**
 * @deprecated Compatibility shim. Use `folderctl moderation <command>` instead.
 * The moderation commands are registered in the shared folderctl registry
 * (see src/cli/registry/moderation.ts) and this builder simply delegates to it
 * so the legacy `moderation` entrypoint keeps working for one release.
 */
export function buildModerationCommand(): Command {
  const program = new Command();
  program
    .name('moderation')
    .description(
      'Moderate folders, portfolios and templates: hide/flag/unhide entries from listings without deleting indexed data.'
    )
    .option('--json', 'Emit machine-readable JSON output')
    .option('--dry-run', 'Show what would happen without applying changes')
    .option('--yes', 'Skip confirmation prompts')
    .option('--network <network>', 'Target network (e.g. mainnet, testnet)');

  registerModerationCommands(program, {
    runAction,
    getPool,
    parseEntityType,
  });

  return program;
}

/* istanbul ignore next */
if (require.main === module) {
  buildModerationCommand()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.error(err instanceof Error ? err.message : String(err));
      // Standard folderctl exit codes: 2 usage, 78 config, 1 failure.
      const message = err instanceof Error ? err.message : String(err);
      const isUsage = /Invalid entity type|required\. Pass/i.test(message);
      const isConfig = /Database connection string required/i.test(message);
      process.exit(isUsage ? 2 : isConfig ? 78 : 1);
    });
}

export default buildModerationCommand;