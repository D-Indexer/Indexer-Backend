// Bundles each entrypoint into dist/ as a single CommonJS file with a source map.
// Packages stay external: they are installed next to dist/, and sharp is native.
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const ENTRYPOINTS = {
  server: 'src/server.ts',
  'indexer/main': 'src/indexer/main.ts',
  'indexer/cli': 'src/indexer/cli.ts',
  'db/migrate': 'src/db/migrate.ts',
};

/**
 * `require.main === module` is true for every module of a bundle, so a module
 * that is both a CLI and a library (db/migrate.ts) would run when imported.
 * Only keep the check in the bundle's own entrypoint.
 */
const onlyEntrypointIsMain = (entry) => ({
  name: 'only-entrypoint-is-main',
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, async ({ path }) => {
      const contents = await readFile(path, 'utf8');
      const isEntry = resolve(path) === entry;
      return {
        contents: isEntry ? contents : contents.replaceAll('require.main === module', 'false'),
        loader: 'ts',
      };
    });
  },
});

await rm('dist', { recursive: true, force: true });
await Promise.all(
  Object.entries(ENTRYPOINTS).map(([name, file]) =>
    build({
      entryPoints: { [name]: file },
      outdir: 'dist',
      bundle: true,
      packages: 'external',
      platform: 'node',
      target: 'node22',
      format: 'cjs',
      sourcemap: true,
      logLevel: 'info',
      plugins: [onlyEntrypointIsMain(resolve(file))],
    })
  )
);
