#!/usr/bin/env node
/* global process, console */
/**
 * Production bundler.
 *
 * Bundles the three Node entrypoints with esbuild so the release image only
 * needs `dist/` plus production dependencies. Packages stay external because
 * they are installed in the runtime image (`npm ci --omit=dev`), which keeps
 * native addons such as `sharp` and `pg` working.
 */
import { build } from 'esbuild';
import { access, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

export const ENTRY_POINTS = ['src/server.ts', 'src/indexer/main.ts', 'src/indexer/cli.ts'];

export const EXPECTED_OUTPUTS = ['dist/server.js', 'dist/indexer/main.js', 'dist/indexer/cli.js'];

export async function buildBundle() {
  const outdir = resolve(repoRoot, 'dist');
  await rm(outdir, { recursive: true, force: true });

  await build({
    absWorkingDir: repoRoot,
    entryPoints: ENTRY_POINTS,
    outbase: 'src',
    outdir,
    bundle: true,
    platform: 'node',
    target: 'node22',
    // package.json has no "type": "module", so the emitted files are CommonJS.
    format: 'cjs',
    packages: 'external',
    sourcemap: true,
    logLevel: 'info',
  });

  for (const output of EXPECTED_OUTPUTS) {
    await access(resolve(repoRoot, output));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildBundle().catch((err) => {
    console.error('Build failed:', err);
    process.exit(1);
  });
}
