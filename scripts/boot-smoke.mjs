#!/usr/bin/env node
// Boot-smoke check for the merge queue (issue #327).
//
// Starts the built server, hits every route in scripts/route-manifest.json
// and fails if any of them returns a 5xx (a router that throws at import or
// mount time, or a handler that blows up on the simplest possible request).
// This is intentionally narrow: it does not exercise business logic, it only
// asserts the process boots and every router is wired up correctly.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(__dirname, 'route-manifest.json'), 'utf8'));
const port = process.env.PORT ?? '3000';
const base = `http://127.0.0.1:${port}`;

function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = async () => {
      try {
        const res = await fetch(`${base}/health/live`);
        if (res.status === 200) {
          resolve();
          return;
        }
      } catch {
        // Not up yet.
      }
      if (Date.now() > deadline) {
        reject(new Error('Server did not become live in time'));
        return;
      }
      setTimeout(attempt, 500);
    };
    attempt();
  });
}

async function main() {
  const server = spawn('node', ['dist/server.js'], {
    env: { ...process.env, PORT: port },
    stdio: 'inherit',
  });

  let serverExited = false;
  server.once('exit', () => {
    serverExited = true;
  });

  try {
    await waitForHealth(30_000);

    const failures = [];
    for (const route of manifest.routes) {
      const res = await fetch(`${base}${route}`);
      console.log(`GET ${route} -> ${res.status}`);
      if (res.status >= 500) {
        failures.push(`${route} returned ${res.status}`);
      }
    }

    if (failures.length > 0) {
      console.error('::error::boot-smoke found routes that failed to serve a request:');
      for (const failure of failures) {
        console.error(`  - ${failure}`);
      }
      process.exitCode = 1;
    } else {
      console.log(`boot-smoke: all ${manifest.routes.length} routes answered without a 5xx`);
    }
  } finally {
    if (!serverExited) {
      server.kill('SIGTERM');
    }
  }
}

main().catch((error) => {
  console.error('::error::boot-smoke failed:', error);
  process.exitCode = 1;
});
