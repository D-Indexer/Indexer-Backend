#!/usr/bin/env tsx
/**
 * Generates the error catalogue table in docs/api.md from ERROR_DEFINITIONS,
 * the single runtime registry in src/http/errors.ts.
 *
 * Usage:
 *   npm run docs:errors           # write docs/api.md
 *   npm run docs:errors -- --check
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_DEFINITIONS, PROBLEM_TYPE_BASE } from '../src/http/errors.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const apiDocPath = resolve(root, 'docs/api.md');

export const START_MARKER = '<!-- BEGIN GENERATED ERROR CATALOGUE -->';
export const END_MARKER = '<!-- END GENERATED ERROR CATALOGUE -->';

function renderCatalogue(): string {
  const lines = [
    START_MARKER,
    '',
    'All errors use `Content-Type: application/problem+json` (RFC 9457). The `type` value is a stable URI.',
    '',
    '| Code | Status | Title | Type | Meaning |',
    '| ---- | ------ | ----- | ---- | ------- |',
    ...ERROR_DEFINITIONS.map(
      (d) => `| \`${d.code}\` | \`${d.status}\` | ${d.title} | \`${d.type}\` | ${d.description} |`
    ),
    '',
    END_MARKER,
  ];
  return lines.join('\n');
}

export function generateApiDoc(source: string): string {
  const start = source.indexOf(START_MARKER);
  const end = source.indexOf(END_MARKER);
  const rendered = renderCatalogue();
  if (start !== -1 && end !== -1 && end > start) {
    return source.slice(0, start) + rendered + source.slice(end + END_MARKER.length);
  }
  return `${source.trimEnd()}\n\n## Error catalogue\n\n${rendered}\n`;
}

function main() {
  const check = process.argv.includes('--check');
  const current = readFileSync(apiDocPath, 'utf8');
  const next = generateApiDoc(current);
  if (check) {
    if (next !== current) {
      console.error('docs/api.md error catalogue is out of date. Run npm run docs:errors.');
      process.exit(1);
    }
    return;
  }
  writeFileSync(apiDocPath, next);
  void PROBLEM_TYPE_BASE;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
