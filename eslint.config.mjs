// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'coverage/', 'node_modules/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Express augments Request through a global namespace declaration.
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      // Ban non-null assertions (`!`) so the compiler's strictness (issue #256) is not
      // bypassed. Justified exceptions must use an inline
      // `// eslint-disable-next-line @typescript-eslint/no-non-null-assertion`
      // with an explanatory comment.
      '@typescript-eslint/no-non-null-assertion': 'error',
      eqeqeq: ['error', 'always'],
      'no-console': 'error',
    },
  },
  {
    // Issue #329: the inferred Env type (src/config/env.ts) is the only
    // sanctioned way to read configuration. Reading `process.env` directly
    // bypasses validation, defaults and the deprecated-alias mapping, and is
    // how undeclared variables silently become `undefined`.
    //
    // This is scoped to the modules already migrated onto getEnv() rather
    // than `src/**/*.ts`: several other modules (src/container.ts,
    // src/db/listen.ts, src/db/migrate.ts, src/indexer/**) still read
    // process.env directly and are out of scope for this change. Widen the
    // `files` glob as each of those is migrated; the end state is `src/**/*.ts`
    // with the same exemptions as below.
    files: [
      'src/cache/**/*.ts',
      'src/routes/federation.routes.ts',
      'src/routes/ipfs.routes.ts',
      'src/routes/stream.routes.ts',
      'src/middleware/uploadSemaphore.ts',
      'src/utils/errorReporter.ts',
    ],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'Read configuration through getEnv()/AppEnv (src/config/env.ts) instead of process.env directly. ' +
            'Add the variable to envSchema if it is missing.',
        },
      ],
    },
  },
  {
    // Tests build loose fakes; the logger and CLI write to the console by design.
    files: ['src/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-console': 'off',
    },
  },
  {
    // The logger must work before config validation runs (startup errors,
    // or while reporting that the config itself is invalid), so it reads
    // LOG_LEVEL directly with its own fallback. See src/utils/logger.ts.
    files: ['src/utils/logger.ts'],
    rules: { 'no-restricted-properties': 'off' },
  },
  {
    files: ['src/utils/logger.ts', 'src/indexer/cli.ts'],
    rules: { 'no-console': 'off' },
  },
  prettier
);