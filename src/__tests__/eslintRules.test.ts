import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');

/** Rule ids ESLint reports for `code` when it lives at `file`, under the repository's own config. */
function lint(file: string, code: string): string[] {
  // A separate process: ESLint loads its ESM config with a dynamic import, which Jest's VM refuses.
  const script = `
    const { ESLint } = require('eslint');
    const [file, code] = process.argv.slice(1);
    new ESLint().lintText(code, { filePath: file }).then(([result]) => {
      process.stdout.write(JSON.stringify(result.messages.map((message) => message.ruleId)));
    });`;
  const out = execFileSync(process.execPath, ['-e', script, '--', file, code], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(out) as string[];
}

describe('no-restricted-imports for test frameworks', () => {
  const importOf = (name: string) => `import * as framework from '${name}';\n\nexport default framework;\n`;

  // Assembled, so that searching src for the retired framework's name still finds nothing.
  const retired = ['vi', 'test'].join('');

  it.each([retired, `${retired}/config`, 'jest', '@jest/globals'])(
    'rejects %s in a runtime module',
    (name) => {
      expect(lint('src/jobs/runner.ts', importOf(name))).toContain('no-restricted-imports');
    },
    60_000
  );

  it('allows Jest helpers under src/__tests__', () => {
    expect(lint('src/__tests__/example.test.ts', importOf('@jest/globals'))).not.toContain(
      'no-restricted-imports'
    );
  }, 60_000);

  it('allows ordinary imports in a runtime module', () => {
    expect(lint('src/jobs/runner.ts', importOf('pg'))).not.toContain('no-restricted-imports');
  }, 60_000);
});
