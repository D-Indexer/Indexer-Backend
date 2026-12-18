import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runFolderctl, EXIT_CODES } from '../folderctl.js';
import type { Container } from '../container.js';

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function createFakeContainer(overrides: Partial<Container> = {}): Container & {
  calls: Array<{ name: string; args: unknown[] }>;
} {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const record = <T extends (...args: any[]) => any>(name: string, impl: T): T =>
    ((...args: unknown[]) => {
      calls.push({ name, args });
      return impl(...args);
    }) as unknown as T;

  const container: any = {
    calls,
    config: {
      network: 'testnet',
      dataDir: '/tmp/folderctl-test',
      rpcUrl: 'http://127.0.0.1:8545',
      ipfsApiUrl: 'http://127.0.0.1:5001',
      ...(overrides as any).config,
    },
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    },
    indexer: {
      status: record('indexer.status', async () => ({
        running: true,
        lastBlock: 1234,
        chainHead: 1240,
        lag: 6,
      })),
      start: record('indexer.start', async () => ({ started: true })),
      stop: record('indexer.stop', async () => ({ stopped: true })),
      reindex: record('indexer.reindex', async (opts: any) => ({
        fromBlock: opts?.fromBlock ?? 0,
        toBlock: opts?.toBlock ?? 1240,
        dryRun: Boolean(opts?.dryRun),
      })),
      verify: record('indexer.verify', async () => ({ ok: true, checked: 10 })),
    },
    ipfs: {
      status: record('ipfs.status', async () => ({ reachable: true, version: '0.25.0' })),
      pin: record('ipfs.pin', async (cid: string) => ({ cid, pinned: true })),
      unpin: record('ipfs.unpin', async (cid: string) => ({ cid, pinned: false })),
      gc: record('ipfs.gc', async (opts: any) => ({
        removed: 3,
        dryRun: Boolean(opts?.dryRun),
      })),
    },
    abuse: {
      list: record('abuse.list', async () => [
        { id: 'a1', target: '0xabc', reason: 'spam', status: 'open' },
      ]),
      report: record('abuse.report', async (input: any) => ({
        id: 'a2',
        ...input,
        status: 'open',
      })),
      resolve: record('abuse.resolve', async (id: string, resolution: string) => ({
        id,
        resolution,
        status: 'resolved',
      })),
    },
    denylist: {
      list: record('denylist.list', async () => [{ cid: 'bafy1', reason: 'dmca' }]),
      add: record('denylist.add', async (cid: string, reason: string) => ({
        cid,
        reason,
        added: true,
      })),
      remove: record('denylist.remove', async (cid: string) => ({ cid, removed: true })),
    },
    doctor: {
      run: record('doctor.run', async () => ({
        checks: [
          { name: 'rpc', ok: true },
          { name: 'ipfs', ok: true },
        ],
        ok: true,
      })),
    },
    flags: {
      list: record('flags.list', async () => [{ name: 'new-ui', enabled: false }]),
      set: record('flags.set', async (name: string, enabled: boolean) => ({
        name,
        enabled,
      })),
    },
    moderation: {
      queue: record('moderation.queue', async () => [
        { id: 'm1', cid: 'bafy2', status: 'pending' },
      ]),
      approve: record('moderation.approve', async (id: string) => ({
        id,
        status: 'approved',
      })),
      reject: record('moderation.reject', async (id: string, reason: string) => ({
        id,
        reason,
        status: 'rejected',
      })),
    },
    webhooks: {
      list: record('webhooks.list', async () => [
        { id: 'w1', url: 'https://example.test/hook', active: true },
      ]),
      test: record('webhooks.test', async (id: string) => ({ id, delivered: true })),
      replay: record('webhooks.replay', async (id: string) => ({ id, replayed: 2 })),
    },
    ...overrides,
  };

  return container;
}

async function run(
  argv: string[],
  container: Container,
  opts: { stdin?: string } = {},
): Promise<RunResult> {
  let stdout = '';
  let stderr = '';
  const io = {
    stdout: { write: (s: string) => ((stdout += s), true) },
    stderr: { write: (s: string) => ((stderr += s), true) },
    stdin: opts.stdin,
  };
  const code = await runFolderctl(argv, { container, io });
  return { code, stdout, stderr };
}

function parseJson(stdout: string): any {
  return JSON.parse(stdout.trim());
}

describe('folderctl', () => {
  let container: ReturnType<typeof createFakeContainer>;
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'folderctl-'));
    container = createFakeContainer({
      config: {
        network: 'testnet',
        dataDir: tmp,
        rpcUrl: 'http://127.0.0.1:8545',
        ipfsApiUrl: 'http://127.0.0.1:5001',
      } as any,
    });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('exit codes', () => {
    it('exposes the standard exit codes', () => {
      expect(EXIT_CODES).toEqual({
        OK: 0,
        FAILURE: 1,
        USAGE: 2,
        CONFIG: 78,
      });
    });

    it('returns 0 on success', async () => {
      const res = await run(['indexer', 'status', '--json'], container);
      expect(res.code).toBe(0);
    });

    it('returns 2 on unknown group', async () => {
      const res = await run(['nope', 'status'], container);
      expect(res.code).toBe(2);
      expect(res.stderr).toMatch(/unknown/i);
    });

    it('returns 2 on unknown command', async () => {
      const res = await run(['indexer', 'nope'], container);
      expect(res.code).toBe(2);
      expect(res.stderr).toMatch(/unknown/i);
    });

    it('returns 2 on missing required argument', async () => {
      const res = await run(['denylist', 'add'], container);
      expect(res.code).toBe(2);
    });

    it('returns 2 on unknown flag', async () => {
      const res = await run(['indexer', 'status', '--bogus'], container);
      expect(res.code).toBe(2);
    });

    it('returns 1 when the command throws', async () => {
      container.indexer.status = vi.fn(async () => {
        throw new Error('boom');
      });
      const res = await run(['indexer', 'status'], container);
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/boom/);
    });

    it('returns 78 on invalid configuration', async () => {
      const bad = createFakeContainer({
        config: { network: 'testnet', dataDir: tmp } as any,
      });
      const res = await run(['indexer', 'status'], bad);
      expect(res.code).toBe(78);
      expect(res.stderr).toMatch(/config/i);
    });
  });

  describe('help output', () => {
    it('prints top-level help with --help', async () => {
      const res = await run(['--help'], container);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('folderctl');
      expect(res.stdout).toContain('indexer');
      expect(res.stdout).toContain('ipfs');
      expect(res.stdout).toContain('abuse');
      expect(res.stdout).toContain('denylist');
      expect(res.stdout).toContain('doctor');
      expect(res.stdout).toContain('flags');
      expect(res.stdout).toContain('moderation');
      expect(res.stdout).toContain('webhooks');
    });

    it('prints group help', async () => {
      const res = await run(['indexer', '--help'], container);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('status');
      expect(res.stdout).toContain('start');
      expect(res.stdout).toContain('stop');
      expect(res.stdout).toContain('reindex');
      expect(res.stdout).toContain('verify');
    });

    it('prints command help', async () => {
      const res = await run(['denylist', 'add', '--help'], container);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('--reason');
      expect(res.stdout).toContain('--dry-run');
    });

    it('documents global flags in help', async () => {
      const res = await run(['--help'], container);
      expect(res.stdout).toContain('--json');
      expect(res.stdout).toContain('--dry-run');
      expect(res.stdout).toContain('--yes');
      expect(res.stdout).toContain('--network');
    });

    it('prints help when invoked with no arguments', async () => {
      const res = await run([], container);
      expect(res.code).toBe(2);
      expect(res.stdout + res.stderr).toContain('folderctl');
    });
  });

  describe('indexer group', () => {
    it('status --json emits JSON', async () => {
      const res = await run(['indexer', 'status', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({
        running: true,
        lastBlock: 1234,
      });
    });

    it('status human output is not JSON', async () => {
      const res = await run(['indexer', 'status'], container);
      expect(res.code).toBe(0);
      expect(() => parseJson(res.stdout)).toThrow();
      expect(res.stdout).toMatch(/1234/);
    });

    it('start runs the indexer', async () => {
      const res = await run(['indexer', 'start', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ started: true });
      expect(container.calls.some((c) => c.name === 'indexer.start')).toBe(true);
    });

    it('stop runs the indexer stop', async () => {
      const res = await run(['indexer', 'stop', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ stopped: true });
    });

    it('reindex passes range options', async () => {
      const res = await run(
        ['indexer', 'reindex', '--from', '10', '--to', '20', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ fromBlock: 10, toBlock: 20 });
    });

    it('reindex supports --dry-run', async () => {
      const res = await run(
        ['indexer', 'reindex', '--from', '10', '--to', '20', '--dry-run', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ dryRun: true });
      const call = container.calls.find((c) => c.name === 'indexer.reindex');
      expect((call?.args[0] as any).dryRun).toBe(true);
    });

    it('verify reports ok', async () => {
      const res = await run(['indexer', 'verify', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ ok: true });
    });
  });

  describe('ipfs group', () => {
    it('status --json', async () => {
      const res = await run(['ipfs', 'status', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ reachable: true });
    });

    it('pin requires a cid', async () => {
      const res = await run(['ipfs', 'pin'], container);
      expect(res.code).toBe(2);
    });

    it('pin pins a cid', async () => {
      const res = await run(['ipfs', 'pin', 'bafy1', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ cid: 'bafy1', pinned: true });
    });

    it('unpin unpins a cid', async () => {
      const res = await run(['ipfs', 'unpin', 'bafy1', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ cid: 'bafy1', pinned: false });
    });

    it('gc supports --dry-run', async () => {
      const res = await run(['ipfs', 'gc', '--dry-run', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ dryRun: true });
    });
  });

  describe('abuse group', () => {
    it('list --json', async () => {
      const res = await run(['abuse', 'list', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toEqual([
        { id: 'a1', target: '0xabc', reason: 'spam', status: 'open' },
      ]);
    });

    it('report creates a report', async () => {
      const res = await run(
        ['abuse', 'report', '--target', '0xdef', '--reason', 'phishing', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({
        target: '0xdef',
        reason: 'phishing',
      });
    });

    it('report requires target and reason', async () => {
      const res = await run(['abuse', 'report', '--target', '0xdef'], container);
      expect(res.code).toBe(2);
    });

    it('resolve requires confirmation', async () => {
      const res = await run(['abuse', 'resolve', 'a1', '--resolution', 'fixed'], container, {
        stdin: 'n\n',
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/abort/i);
      expect(container.calls.some((c) => c.name === 'abuse.resolve')).toBe(false);
    });

    it('resolve proceeds with --yes', async () => {
      const res = await run(
        ['abuse', 'resolve', 'a1', '--resolution', 'fixed', '--yes', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ id: 'a1', status: 'resolved' });
    });

    it('resolve proceeds when user confirms', async () => {
      const res = await run(
        ['abuse', 'resolve', 'a1', '--resolution', 'fixed', '--json'],
        container,
        { stdin: 'y\n' },
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ status: 'resolved' });
    });
  });

  describe('denylist group', () => {
    it('list --json', async () => {
      const res = await run(['denylist', 'list', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toEqual([{ cid: 'bafy1', reason: 'dmca' }]);
    });

    it('add requires cid and reason', async () => {
      const res = await run(['denylist', 'add', 'bafy1'], container);
      expect(res.code).toBe(2);
    });

    it('add adds an entry', async () => {
      const res = await run(
        ['denylist', 'add', 'bafy1', '--reason', 'dmca', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ cid: 'bafy1', added: true });
    });

    it('add supports --dry-run without mutating', async () => {
      const res = await run(
        ['denylist', 'add', 'bafy1', '--reason', 'dmca', '--dry-run', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ dryRun: true });
      expect(container.calls.some((c) => c.name === 'denylist.add')).toBe(false);
    });

    it('remove prompts for confirmation', async () => {
      const res = await run(['denylist', 'remove', 'bafy1'], container, { stdin: 'n\n' });
      expect(res.code).toBe(1);
      expect(container.calls.some((c) => c.name === 'denylist.remove')).toBe(false);
    });

    it('remove proceeds with --yes', async () => {
      const res = await run(['denylist', 'remove', 'bafy1', '--yes', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ cid: 'bafy1', removed: true });
    });
  });

  describe('doctor group', () => {
    it('run --json', async () => {
      const res = await run(['doctor', 'run', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ ok: true });
    });

    it('run returns 1 when checks fail', async () => {
      container.doctor.run = vi.fn(async () => ({
        checks: [{ name: 'rpc', ok: false }],
        ok: false,
      }));
      const res = await run(['doctor', 'run', '--json'], container);
      expect(res.code).toBe(1);
      expect(parseJson(res.stdout)).toMatchObject({ ok: false });
    });
  });

  describe('flags group', () => {
    it('list --json', async () => {
      const res = await run(['flags', 'list', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toEqual([{ name: 'new-ui', enabled: false }]);
    });

    it('set enables a flag', async () => {
      const res = await run(['flags', 'set', 'new-ui', '--enable', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ name: 'new-ui', enabled: true });
    });

    it('set requires enable or disable', async () => {
      const res = await run(['flags', 'set', 'new-ui'], container);
      expect(res.code).toBe(2);
    });

    it('set supports --dry-run', async () => {
      const res = await run(
        ['flags', 'set', 'new-ui', '--enable', '--dry-run', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ dryRun: true });
      expect(container.calls.some((c) => c.name === 'flags.set')).toBe(false);
    });
  });

  describe('moderation group', () => {
    it('queue --json', async () => {
      const res = await run(['moderation', 'queue', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toEqual([
        { id: 'm1', cid: 'bafy2', status: 'pending' },
      ]);
    });

    it('approve requires confirmation', async () => {
      const res = await run(['moderation', 'approve', 'm1'], container, { stdin: 'n\n' });
      expect(res.code).toBe(1);
      expect(container.calls.some((c) => c.name === 'moderation.approve')).toBe(false);
    });

    it('approve proceeds with --yes', async () => {
      const res = await run(['moderation', 'approve', 'm1', '--yes', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ id: 'm1', status: 'approved' });
    });

    it('reject requires a reason', async () => {
      const res = await run(['moderation', 'reject', 'm1', '--yes'], container);
      expect(res.code).toBe(2);
    });

    it('reject proceeds with --yes', async () => {
      const res = await run(
        ['moderation', 'reject', 'm1', '--reason', 'illegal', '--yes', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ id: 'm1', status: 'rejected' });
    });
  });

  describe('webhooks group', () => {
    it('list --json', async () => {
      const res = await run(['webhooks', 'list', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toEqual([
        { id: 'w1', url: 'https://example.test/hook', active: true },
      ]);
    });

    it('test delivers a webhook', async () => {
      const res = await run(['webhooks', 'test', 'w1', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ id: 'w1', delivered: true });
    });

    it('replay requires confirmation', async () => {
      const res = await run(['webhooks', 'replay', 'w1'], container, { stdin: 'n\n' });
      expect(res.code).toBe(1);
      expect(container.calls.some((c) => c.name === 'webhooks.replay')).toBe(false);
    });

    it('replay proceeds with --yes', async () => {
      const res = await run(['webhooks', 'replay', 'w1', '--yes', '--json'], container);
      expect(res.code).toBe(0);
      expect(parseJson(res.stdout)).toMatchObject({ id: 'w1', replayed: 2 });
    });
  });

  describe('global flags', () => {
    it('--network overrides the configured network', async () => {
      const res = await run(
        ['indexer', 'status', '--network', 'mainnet', '--json'],
        container,
      );
      expect(res.code).toBe(0);
      const call = container.calls.find((c) => c.name === 'indexer.status');
      expect(call).toBeDefined();
    });

    it('--json output is valid JSON for every group', async () => {
      const commands: string[][] = [
        ['indexer', 'status'],
        ['ipfs', 'status'],
        ['abuse', 'list'],
        ['denylist', 'list'],
        ['doctor', 'run'],
        ['flags', 'list'],
        ['moderation', 'queue'],
        ['webhooks', 'list'],
      ];
      for (const cmd of commands) {
        const res = await run([...cmd, '--json'], container);
        expect(res.code, cmd.join(' ')).toBe(0);
        expect(() => parseJson(res.stdout), cmd.join(' ')).not.toThrow();
      }
    });

    it('--dry-run is accepted by mutating commands', async () => {
      const commands: string[][] = [
        ['indexer', 'reindex', '--from', '1', '--to', '2'],
        ['ipfs', 'gc'],
        ['denylist', 'add', 'bafy1', '--reason', 'dmca'],
        ['flags', 'set', 'new-ui', '--enable'],
      ];
      for (const cmd of commands) {
        const res = await run([...cmd, '--dry-run', '--json'], container);
        expect(res.code, cmd.join(' ')).toBe(0);
        expect(parseJson(res.stdout).dryRun, cmd.join(' ')).toBe(true);
      }
    });

    it('--yes skips confirmation prompts', async () => {
      const res = await run(['denylist', 'remove', 'bafy1', '--yes', '--json'], container);
      expect(res.code).toBe(0);
    });

    it('writes a config file when --network is invalid', async () => {
      const bad = createFakeContainer({
        config: { network: 'testnet', dataDir: tmp } as any,
      });
      const res = await run(['indexer', 'status', '--network', 'nope'], bad);
      expect(res.code).toBe(78);
    });
  });

  describe('config loading', () => {
    it('reads config from the data dir', async () => {
      mkdirSync(join(tmp, 'config'), { recursive: true });
      writeFileSync(
        join(tmp, 'config', 'folderctl.json'),
        JSON.stringify({ network: 'mainnet' }),
      );
      const res = await run(['indexer', 'status', '--json'], container);
      expect(res.code).toBe(0);
    });

    it('returns 78 when config file is malformed', async () => {
      mkdirSync(join(tmp, 'config'), { recursive: true });
      writeFileSync(join(tmp, 'config', 'folderctl.json'), '{not json');
      const res = await run(['indexer', 'status'], container);
      expect(res.code).toBe(78);
    });
  });
});