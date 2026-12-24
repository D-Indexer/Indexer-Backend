import { readFileSync } from 'node:fs';
const read = (path: string) => readFileSync(path, 'utf8');
const docs = new Set(
  Array.from(
    read('docs/api.md').matchAll(/^## `((?:GET|POST|DELETE|PUT|PATCH) \/[^`]+|GET \/)`/gm),
    (m) => m[1]
  )
);
const app = read('src/app.ts');
const routes = new Set<string>();
function collect(source: string, prefix: string, receiver: string) {
  for (const [, object, method, path] of source.matchAll(
    /\b(app|router)\.(get|post|delete|put|patch)\(\s*['"]([^'"]+)['"]/g
  )) {
    if (object !== receiver) continue;
    const full = (prefix + path).replace(/\/$/, '') || '/';
    routes.add(method.toUpperCase() + ' ' + full.replace(/\*path$/, '*'));
  }
}
collect(app, '', 'app');
for (const [, factory, file] of app.matchAll(
  /import\s*\{\s*(create\w+Routes)\s*\}\s*from\s*['"]\.\/(routes\/[^'"]+)['"]/g
)) {
  const mount = Array.from(app.matchAll(/app\.use\(\s*['"]([^'"]+)['"]([^;]+);/g)).find((m) =>
    m[2].includes(factory + '(')
  );
  if (mount) collect(read('src/' + file + '.ts'), mount[1], 'router');
}
const missing = [...docs].filter((r) => !routes.has(r));
const extra = [...routes].filter((r) => !docs.has(r));
if (missing.length || extra.length) {
  console.error({ missing, extra });
  process.exitCode = 1;
}
