/* global process */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

test('boot smoke succeeds when route probes return non-5xx responses', async () => {
  const server = createServer((_request, response) => response.writeHead(200).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const child = spawn(process.execPath, ['scripts/boot-smoke.mjs'], {
    env: { ...process.env, BOOT_SMOKE_URL: `http://127.0.0.1:${port}` },
    stdio: 'ignore',
  });
  const [code] = await once(child, 'exit');
  await new Promise((resolve) => server.close(resolve));
  assert.equal(code, 0);
});

test('boot smoke fails when any route returns a 5xx response', async () => {
  const server = createServer((_request, response) => response.writeHead(503).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const child = spawn(process.execPath, ['scripts/boot-smoke.mjs'], {
    env: { ...process.env, BOOT_SMOKE_URL: `http://127.0.0.1:${port}` },
    stdio: 'ignore',
  });
  const [code] = await once(child, 'exit');
  await new Promise((resolve) => server.close(resolve));
  assert.equal(code, 1);
});
