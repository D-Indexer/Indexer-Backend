#!/usr/bin/env node
/**
 * folderctl — single operational CLI entrypoint.
 *
 * Usage: folderctl <group> <command> [options]
 *
 * Global flags:
 *   --json        Emit machine-readable JSON output
 *   --dry-run     Show what would happen without making changes
 *   --yes, -y     Skip confirmation prompts
 *   --network     Target network (e.g. mainnet, testnet)
 *   --help, -h    Show help
 *
 * Exit codes:
 *   0  ok
 *   1  failure
 *   2  usage error
 *   78 configuration error
 */

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_CONFIG = 78;

export interface GlobalFlags {
  json: boolean;
  dryRun: boolean;
  yes: boolean;
  network?: string;
  help: boolean;
}

export interface ParsedArgs {
  group?: string;
  command?: string;
  positionals: string[];
  flags: GlobalFlags;
  commandFlags: Record<string, string | boolean>;
}

export interface CommandContext {
  flags: GlobalFlags;
  args: string[];
  commandFlags: Record<string, string | boolean>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env: NodeJS.ProcessEnv;
}

export interface CommandDefinition {
  name: string;
  summary: string;
  usage?: string;
  flags?: Record<string, string>;
  run: (ctx: CommandContext) => Promise<number> | number;
}

export interface GroupDefinition {
  name: string;
  summary: string;
  commands: CommandDefinition[];
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const GLOBAL_FLAG_NAMES = new Set(['json', 'dry-run', 'yes', 'network', 'help']);

const GLOBAL_FLAG_ALIASES: Record<string, string> = {
  h: 'help',
  y: 'yes',
};

function parseFlagToken(token: string): { name: string; value?: string } {
  const body = token.replace(/^--?/, '');
  const eqIndex = body.indexOf('=');
  if (eqIndex !== -1) {
    return { name: body.slice(0, eqIndex), value: body.slice(eqIndex + 1) };
  }
  return { name: body };
}

/**
 * Single argument parser shared by all commands.
 * Global flags may appear anywhere; unknown flags are collected into commandFlags.
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags: GlobalFlags = {
    json: false,
    dryRun: false,
    yes: false,
    help: false,
  };
  const commandFlags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith('-') && token !== '-') {
      const { name: rawName, value } = parseFlagToken(token);
      const name = GLOBAL_FLAG_ALIASES[rawName] ?? rawName;

      if (GLOBAL_FLAG_NAMES.has(name)) {
        switch (name) {
          case 'json':
            flags.json = true;
            break;
          case 'dry-run':
            flags.dryRun = true;
            break;
          case 'yes':
            flags.yes = true;
            break;
          case 'help':
            flags.help = true;
            break;
          case 'network': {
            const next = value ?? argv[i + 1];
            if (next === undefined || (value === undefined && next.startsWith('-'))) {
              throw new UsageError('Missing value for --network');
            }
            flags.network = next;
            if (value === undefined) i += 1;
            break;
          }
        }
        continue;
      }

      // Command-specific flag.
      if (value !== undefined) {
        commandFlags[name] = value;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          commandFlags[name] = next;
          i += 1;
        } else {
          commandFlags[name] = true;
        }
      }
      continue;
    }

    positionals.push(token);
  }

  const [group, command, ...rest] = positionals;
  return {
    group,
    command,
    positionals: rest,
    flags,
    commandFlags,
  };
}

export function formatGlobalHelp(groups: GroupDefinition[]): string {
  const lines: string[] = [];
  lines.push('folderctl — operational CLI');
  lines.push('');
  lines.push('Usage:');
  lines.push('  folderctl <group> <command> [options]');
  lines.push('');
  lines.push('Global flags:');
  lines.push('  --json          Emit machine-readable JSON output');
  lines.push('  --dry-run       Show what would happen without making changes');
  lines.push('  --yes, -y       Skip confirmation prompts');
  lines.push('  --network <net> Target network');
  lines.push('  --help, -h      Show help');
  lines.push('');
  lines.push('Groups:');
  const width = Math.max(...groups.map((g) => g.name.length), 0);
  for (const group of groups) {
    lines.push(`  ${group.name.padEnd(width)}  ${group.summary}`);
  }
  lines.push('');
  lines.push('Run `folderctl <group> --help` or `folderctl <group> <command> --help` for details.');
  return lines.join('\n');
}

export function formatGroupHelp(group: GroupDefinition): string {
  const lines: string[] = [];
  lines.push(`folderctl ${group.name} — ${group.summary}`);
  lines.push('');
  lines.push('Usage:');
  lines.push(`  folderctl ${group.name} <command> [options]`);
  lines.push('');
  lines.push('Commands:');
  const width = Math.max(...group.commands.map((c) => c.name.length), 0);
  for (const command of group.commands) {
    lines.push(`  ${command.name.padEnd(width)}  ${command.summary}`);
  }
  lines.push('');
  lines.push('Global flags: --json, --dry-run, --yes, --network <net>, --help');
  return lines.join('\n');
}

export function formatCommandHelp(group: GroupDefinition, command: CommandDefinition): string {
  const lines: string[] = [];
  lines.push(`folderctl ${group.name} ${command.name} — ${command.summary}`);
  lines.push('');
  lines.push('Usage:');
  lines.push(`  ${command.usage ?? `folderctl ${group.name} ${command.name} [options]`}`);
  lines.push('');
  if (command.flags && Object.keys(command.flags).length > 0) {
    lines.push('Command flags:');
    const width = Math.max(...Object.keys(command.flags).map((f) => f.length), 0);
    for (const [flag, description] of Object.entries(command.flags)) {
      lines.push(`  --${flag.padEnd(width)}  ${description}`);
    }
    lines.push('');
  }
  lines.push('Global flags: --json, --dry-run, --yes, --network <net>, --help');
  return lines.join('\n');
}

export function formatRegistry(groups: GroupDefinition[]): string {
  const lines: string[] = [];
  lines.push('# folderctl CLI reference');
  lines.push('');
  lines.push('Generated from the command registry.');
  lines.push('');
  lines.push('Global flags: `--json`, `--dry-run`, `--yes`, `--network <net>`, `--help`.');
  lines.push('');
  lines.push('Exit codes: `0` ok, `1` failure, `2` usage, `78` config.');
  lines.push('');
  for (const group of groups) {
    lines.push(`## ${group.name}`);
    lines.push('');
    lines.push(group.summary);
    lines.push('');
    for (const command of group.commands) {
      lines.push(`### \`folderctl ${group.name} ${command.name}\``);
      lines.push('');
      lines.push(command.summary);
      lines.push('');
      lines.push('```');
      lines.push(command.usage ?? `folderctl ${group.name} ${command.name} [options]`);
      lines.push('```');
      lines.push('');
      if (command.flags && Object.keys(command.flags).length > 0) {
        for (const [flag, description] of Object.entries(command.flags)) {
          lines.push(`- \`--${flag}\`: ${description}`);
        }
        lines.push('');
      }
    }
  }
  return lines.join('\n');
}

function createStubCommand(name: string, summary: string): CommandDefinition {
  return {
    name,
    summary,
    run: async (ctx) => {
      const payload = {
        group: ctx.commandFlags.__group,
        command: name,
        dryRun: ctx.flags.dryRun,
        network: ctx.flags.network ?? null,
        args: ctx.args,
      };
      if (ctx.flags.json) {
        ctx.stdout(JSON.stringify(payload));
      } else {
        ctx.stdout(`[${String(payload.group)}] ${name}: not yet wired to implementation`);
      }
      return EXIT_OK;
    },
  };
}

function createGroup(name: string, summary: string, commands: Array<[string, string]>): GroupDefinition {
  return {
    name,
    summary,
    commands: commands.map(([cmdName, cmdSummary]) => createStubCommand(cmdName, cmdSummary)),
  };
}

/**
 * Command registry. Each group maps to the operational commands that were
 * previously exposed through separate entrypoints.
 */
export const registry: GroupDefinition[] = [
  createGroup('indexer', 'Indexer operations', [
    ['start', 'Start the indexer'],
    ['status', 'Show indexer status'],
    ['reindex', 'Reindex a range of blocks'],
  ]),
  createGroup('ipfs', 'IPFS operations', [
    ['pin', 'Pin a CID'],
    ['unpin', 'Unpin a CID'],
    ['status', 'Show IPFS status'],
  ]),
  createGroup('abuse', 'Abuse reporting', [
    ['report', 'File an abuse report'],
    ['list', 'List abuse reports'],
  ]),
  createGroup('denylist', 'Denylist management', [
    ['add', 'Add an entry to the denylist'],
    ['remove', 'Remove an entry from the denylist'],
    ['list', 'List denylist entries'],
  ]),
  createGroup('doctor', 'Diagnostics', [
    ['run', 'Run health checks'],
  ]),
  createGroup('flags', 'Feature flags', [
    ['list', 'List feature flags'],
    ['set', 'Set a feature flag'],
  ]),
  createGroup('moderation', 'Moderation actions', [
    ['review', 'Review a moderation item'],
    ['resolve', 'Resolve a moderation item'],
  ]),
  createGroup('webhooks', 'Webhook management', [
    ['list', 'List webhooks'],
    ['deliver', 'Redeliver a webhook'],
  ]),
];

export function findGroup(name: string): GroupDefinition | undefined {
  return registry.find((g) => g.name === name);
}

export function findCommand(group: GroupDefinition, name: string): CommandDefinition | undefined {
  return group.commands.find((c) => c.name === name);
}

export interface RunOptions {
  argv?: string[];
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

export async function run(argv: string[], options: RunOptions = {}): Promise<number> {
  const stdout = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  const env = options.env ?? process.env;

  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      stderr(`error: ${err.message}`);
      return EXIT_USAGE;
    }
    throw err;
  }

  const { group: groupName, command: commandName, positionals, flags, commandFlags } = parsed;

  if (!groupName || flags.help && !groupName) {
    stdout(formatGlobalHelp(registry));
    return EXIT_OK;
  }

  const group = findGroup(groupName);
  if (!group) {
    stderr(`error: unknown group '${groupName}'`);
    stderr('Run `folderctl --help` for available groups.');
    return EXIT_USAGE;
  }

  if (!commandName || (flags.help && !commandName)) {
    stdout(formatGroupHelp(group));
    return EXIT_OK;
  }

  const command = findCommand(group, commandName);
  if (!command) {
    stderr(`error: unknown command '${commandName}' in group '${groupName}'`);
    stderr(`Run \`folderctl ${group.name} --help\` for available commands.`);
    return EXIT_USAGE;
  }

  if (flags.help) {
    stdout(formatCommandHelp(group, command));
    return EXIT_OK;
  }

  const ctx: CommandContext = {
    flags,
    args: positionals,
    commandFlags: { ...commandFlags, __group: group.name },
    stdout,
    stderr,
    env,
  };

  try {
    const code = await command.run(ctx);
    return typeof code === 'number' ? code : EXIT_OK;
  } catch (err) {
    if (err instanceof UsageError) {
      stderr(`error: ${err.message}`);
      return EXIT_USAGE;
    }
    if (err instanceof ConfigError) {
      stderr(`config error: ${err.message}`);
      return EXIT_CONFIG;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (flags.json) {
      stdout(JSON.stringify({ ok: false, error: message }));
    } else {
      stderr(`error: ${message}`);
    }
    return EXIT_FAILURE;
  }
}

async function main(): Promise<void> {
  const code = await run(process.argv.slice(2));
  process.exitCode = code;
}

if (require.main === module) {
  void main();
}