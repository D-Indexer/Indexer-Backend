import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve(__dirname, '..', '..', 'scripts', 'check-workflow-scripts.mjs');

function makeRepo(scripts: string[], workflow: string, dockerfile = ''): string {
  const root = mkdtempSync(join(tmpdir(), 'workflow-scripts-'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: Object.fromEntries(scripts.map((s) => [s, 'true'])) })
  );
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), workflow);
  mkdirSync(join(root, 'deploy'), { recursive: true });
  writeFileSync(join(root, 'deploy', 'Dockerfile'), dockerfile);
  return root;
}

function run(root: string): { status: number; stderr: string; stdout: string } {
  try {
    const stdout = execFileSync(process.execPath, [script, root], { encoding: 'utf8' });
    return { status: 0, stderr: '', stdout };
  } catch (err) {
    const failure = err as { status?: number; stderr?: string; stdout?: string };
    return {
      status: failure.status ?? 1,
      stderr: failure.stderr ?? '',
      stdout: failure.stdout ?? '',
    };
  }
}

describe('workflow npm script consistency check', () => {
  it('passes when every referenced script is defined', () => {
    const root = makeRepo(
      ['build', 'test:fuzz'],
      'run: |\n  npm run build\n  npm run test:fuzz\n',
      'RUN npm run build\n'
    );
    try {
      const result = run(root);
      expect(result.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails and names the missing script and file', () => {
    const root = makeRepo(
      ['build'],
      'run: |\n  npm run build\n  npm run docs:config\n',
      'RUN npm run build\n'
    );
    try {
      const result = run(root);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('docs:config');
      expect(result.stderr).toContain('.github/workflows/ci.yml');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks the Dockerfile too', () => {
    const root = makeRepo(['build'], 'run: npm run build\n', 'RUN npm run missing:from:docker\n');
    try {
      const result = run(root);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('missing:from:docker');
      expect(result.stderr).toContain('deploy/Dockerfile');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
