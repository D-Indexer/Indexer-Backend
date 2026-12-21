/**
 * Writes the OpenAPI document and the client's types from src/openapi/contract.ts.
 * Run with `npm run client:generate`. CI runs it and fails if the committed files differ.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as prettier from 'prettier';
import { buildOpenApiDocument } from '../src/openapi/contract';

const ROOT = join(__dirname, '..');
const SPEC_PATH = join(ROOT, 'docs/openapi.json');
const TYPES_PATH = join(ROOT, 'packages/client/src/generated/schema.ts');

async function format(path: string): Promise<void> {
  const options = await prettier.resolveConfig(path);
  writeFileSync(path, await prettier.format(readFileSync(path, 'utf8'), { ...options, filepath: path }));
}

async function main(): Promise<void> {
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  writeFileSync(SPEC_PATH, JSON.stringify(buildOpenApiDocument(version)));
  execFileSync('npx', ['--no-install', 'openapi-typescript', SPEC_PATH, '-o', TYPES_PATH], {
    cwd: ROOT,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await format(SPEC_PATH);
  await format(TYPES_PATH);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
