const baseUrl = process.env.BOOT_SMOKE_URL ?? 'http://127.0.0.1:3000';
const routes = [
  ['GET', '/'],
  ['GET', '/health/live'],
  ['GET', '/health/ready'],
  ['GET', '/health'],
  ['GET', '/folders'],
  ['GET', '/templates'],
  ['GET', '/portfolios/invalid-address'],
  ['POST', '/upload'],
];

const failures = [];
for (const [method, path] of routes) {
  let response;
  try {
    response = await fetch(new URL(path, baseUrl), {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      body: method === 'POST' ? '{}' : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    failures.push(`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`);
    continue;
  }
  console.log(`${method} ${path} -> ${response.status}`);
  if (response.status >= 500) failures.push(`${method} ${path}: HTTP ${response.status}`);
}

if (failures.length > 0) {
  console.error(`Boot smoke failed:\n${failures.join('\n')}`);
  process.exitCode = 1;
}
