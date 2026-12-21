#!/usr/bin/env node
/* global process, console */
/**
 * Verifies that every `npm run <script>` referenced by CI workflows and the
 * Dockerfile is defined in package.json. A missing script otherwise fails only
 * on the exact CI job (or Docker build) that reaches that step.
 *
 * Usage:
 *   node scripts/check-workflow-scripts.mjs [repoRoot]
 */
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NPM_RUN_RE = /\bnpm\s+run\s+([A-Za-z0-9:_-]+)/g;

/** Extracts all `npm run <name>` script names from arbitrary text. */
export function extractNpmRunScripts(text) {
  const scripts = new Set();
  for (const match of text.matchAll(NPM_RUN_RE)) {
    scripts.add(match[1]);
  }
  return [...scripts].sort();
}

async function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => join(dir, entry.name));
}

/**
 * Scans workflows and the Dockerfile, returning any script names that are not
 * defined in package.json.
 */
export async function checkWorkflowScripts(repoRoot) {
  const pkgPath = join(repoRoot, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  const defined = new Set(Object.keys(pkg.scripts ?? {}));

  const files = [
    ...(await listFiles(join(repoRoot, '.github', 'workflows'))).filter((file) => /\.ya?ml$/i.test(file)),
    ...(existsSync(join(repoRoot, 'deploy', 'Dockerfile')) ? [join(repoRoot, 'deploy', 'Dockerfile')] : []),
  ];

  const missing = [];
  const referenced = new Map();

  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const script of extractNpmRunScripts(text)) {
      const key = file.slice(repoRoot.length + 1);
      referenced.set(script, [...(referenced.get(script) ?? []), key]);
      if (!defined.has(script)) {
        missing.push({ script, file: key });
      }
    }
  }

  return { ok: missing.length === 0, missing, referenced };
}

async function main() {
  const repoRoot = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
  const result = await checkWorkflowScripts(repoRoot);
  if (result.ok) {
    console.log(
      `All ${result.referenced.size} npm scripts referenced by workflows and the Dockerfile exist in package.json.`
    );
    return;
  }
  for (const { script, file } of result.missing) {
    console.error(`::error file=${file}::npm run ${script} is referenced but not defined in package.json`);
  }
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
