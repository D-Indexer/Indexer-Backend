import { Command } from 'commander';
import { Pool } from 'pg';
import { getEnv } from '../config/env';
import { ModerationService, ModerationEntityType, ModerationState } from '../services/moderation.service';
import { printDryRun, resolveAuditActor } from './operatorIdentity';

interface CliOptions {
  actor?: string;
  reason?: string;
  databaseUrl?: string;
  dryRun?: boolean;
}

function getPool(options: CliOptions): Pool {
  const env = getEnv();
  const connectionString = options.databaseUrl || env.DATABASE_URL || '';
  if (!connectionString) {
    throw new Error('Database connection string required. Set DATABASE_URL or pass --database-url.');
  }
  return new Pool({ connectionString });
}

function requireActor(options: CliOptions): string {
  const actor = options.actor || getEnv().MODERATION_ACTOR;
  if (!actor || actor.trim().length === 0) {
    throw new Error('An actor is required. Pass --actor or set MODERATION_ACTOR.');
  }
  return actor.trim();
}

function requestedActor(options: CliOptions): string | undefined {
  return options.actor || process.env.MODERATION_ACTOR;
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
  if (normalized === 'folder' || normalized === 'portfolio' || normalized === 'template') {
    return normalized as ModerationEntityType;
  }
  throw new Error(`Invalid entity type "${value}". Expected one of: folder, portfolio, template.`);
}

async function runAction(
  action: 'hide' | 'flag' | 'unhide',
  entityTypeRaw: string,
  key: string,
  options: CliOptions
): Promise<void> {
  const entityType = parseEntityType(entityTypeRaw);
  const pool = getPool(options);
  const service = new ModerationService(pool);

  try {
    const actor = await resolveAuditActor(pool, requestedActor(options));

    if (options.dryRun) {
      const state: ModerationState | null =
        action === 'unhide' ? null : action === 'hide' ? 'hidden' : 'flagged';
      printDryRun(`moderation ${action} ${entityType} "${key}"`, [
        `UPDATE moderation SET state = ${state === null ? 'NULL' : `'${state}'`}, actor = '${actor}' WHERE entity_type = '${entityType}' AND entity_key = '${key}'`,
        `INSERT INTO moderation_audit (entity_type, entity_key, action, state, actor, reason) VALUES ('${entityType}', '${key}', '${action}', ${state === null ? 'NULL' : `'${state}'`}, '${actor}', ${options.reason?.trim() ? `'${options.reason.trim()}'` : 'NULL'})`,
      ]);
      return;
    }

    if (action === 'unhide') {
      await service.clearModeration(entityType, key, actor, options.reason?.trim());
      console.log(`Unhid ${entityType} "${key}" (actor: ${actor}).`);
    } else {
      const reason = requireReason(options);
      const state: ModerationState = action === 'hide' ? 'hidden' : 'flagged';
      await service.setModeration(entityType, key, state, reason, actor);
      console.log(`Set ${entityType} "${key}" to "${state}" (actor: ${actor}, reason: ${reason}).`);
    }
  } finally {
    await pool.end();
  }
}

export function buildModerationCommand(): Command {
  const program = new Command();
  program
    .name('moderation')
    .description(
      'Moderate folders, portfolios and templates: hide/flag/unhide entries from listings without deleting indexed data.'
    );

  const addCommonOptions = (cmd: Command): Command =>
    cmd
      .option('--actor <actor>', 'Actor performing the action (required)')
      .option('--reason <reason>', 'Reason for the action')
      .option('--database-url <url>', 'Database connection string');

  addCommonOptions(
    program.command('hide <entityType> <key>').description('Hide an entry from listings and the directory')
  ).action(async (entityType: string, key: string, options: CliOptions) => {
    await runAction('hide', entityType, key, options);
  });

  addCommonOptions(
    program
      .command('flag <entityType> <key>')
      .description('Flag an entry for review (still visible until hidden)')
  ).action(async (entityType: string, key: string, options: CliOptions) => {
    await runAction('flag', entityType, key, options);
  });

  addCommonOptions(
    program
      .command('unhide <entityType> <key>')
      .description('Remove moderation state so the entry is listed again')
  ).action(async (entityType: string, key: string, options: CliOptions) => {
    await runAction('unhide', entityType, key, options);
  });

  addCommonOptions(
    program
      .command('list [entityType]')
      .description('List current moderation entries (optionally filtered by entity type)')
  ).action(async (entityType: string | undefined, options: CliOptions) => {
    const pool = getPool(options);
    const service = new ModerationService(pool);
    try {
      const filter = entityType ? parseEntityType(entityType) : undefined;
      const entries = await service.listModeration(filter);
      if (entries.length === 0) {
        console.log('No moderation entries.');
        return;
      }
      for (const entry of entries) {
        console.log(
          `${entry.entityType}\t${entry.entityKey}\t${entry.state}\t${entry.actor}\t${entry.reason ?? ''}\t${entry.updatedAt.toISOString()}`
        );
      }
    } finally {
      await pool.end();
    }
  });

  addCommonOptions(
    program.command('audit [entityType] [key]').description('Show the moderation audit trail')
  ).action(async (entityType: string | undefined, key: string | undefined, options: CliOptions) => {
    const pool = getPool(options);
    const service = new ModerationService(pool);
    try {
      const filter = entityType ? parseEntityType(entityType) : undefined;
      const entries = await service.listAudit(filter, key);
      if (entries.length === 0) {
        console.log('No audit entries.');
        return;
      }
      for (const entry of entries) {
        console.log(
          `${entry.createdAt.toISOString()}\t${entry.entityType}\t${entry.entityKey}\t${entry.action}\t${entry.state ?? ''}\t${entry.actor}\t${entry.reason ?? ''}`
        );
      }
    } finally {
      await pool.end();
    }
  });

  const confusables = program.command('confusables').description('Review visually confusable folder names');

  addCommonOptions(confusables.command('list').description('List names awaiting review')).action(
    async (options: CliOptions) => {
      const pool = getPool(options);
      try {
        for (const flag of await listConfusables(pool)) {
          // eslint-disable-next-line no-console
          console.log(`${flag.name}\t${flag.owner}\t${flag.confusable_with.join(',')}`);
        }
      } finally {
        await pool.end();
      }
    }
  );

  addCommonOptions(
    confusables.command('clear <name>').description('Mark a name as reviewed so federation resolves it again')
  ).action(async (name: string, options: CliOptions) => {
    const actor = requireActor(options);
    const pool = getPool(options);
    try {
      if (!(await clearConfusable(pool, name, actor))) throw new Error(`"${name}" has no open confusable flag.`);
      // eslint-disable-next-line no-console
      console.log(`Cleared "${name}" (actor: ${actor}).`);
    } finally {
      await pool.end();
    }
  });

  addCommonOptions(
    confusables.command('backfill').description('Index folders stored before confusable detection existed')
  ).action(async (options: CliOptions) => {
    const pool = getPool(options);
    try {
      // eslint-disable-next-line no-console
      console.log(`Indexed ${await backfillSkeletons(pool)} folders.`);
    } finally {
      await pool.end();
    }
  });

  return program;
}

/* istanbul ignore next */
if (require.main === module) {
  buildModerationCommand()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

export default buildModerationCommand;
