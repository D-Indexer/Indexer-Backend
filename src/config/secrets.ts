import { readFileSync } from 'fs';

/**
 * Message shown instead of a secret value in error output, so a bad
 * DATABASE_URL or similar never leaks into CI logs or error trackers.
 */
export const REDACTED = '<redacted>';

/**
 * Env var names whose values must never be logged or echoed back in a
 * validation error. Kept in sync with `envVarMeta`'s `secret: true` entries
 * in `src/config/env.ts`.
 */
const SECRET_FIELDS = new Set([
  'DATABASE_URL',
  'DATABASE_DIRECT_URL',
  'IPFS_API_AUTH',
  'UPLOAD_IP_HASH_SALT',
  'STELLAR_RPC_HEADERS',
  'ERROR_TRACKING_DSN',
]);

export function isSecretField(path: (string | number)[]): boolean {
  const field = path[0];
  return typeof field === 'string' && SECRET_FIELDS.has(field);
}

export interface ResolvedSecretFiles {
  /** A copy of `source` with every `<KEY>_FILE` resolved into `<KEY>`. */
  env: NodeJS.ProcessEnv;
  /** One entry per `<KEY>_FILE` that could not be read. */
  issues: { path: string[]; message: string }[];
}

/**
 * Supports the `*_FILE` convention used by the Docker secrets mounts in
 * `deploy/docker-compose.yml` (e.g. `DATABASE_URL_FILE`,
 * `IPFS_API_AUTH_FILE`): for every `<KEY>_FILE` variable, read the file it
 * points at and use its (trimmed) contents as `<KEY>`, unless `<KEY>` is
 * already set directly. This keeps secrets out of `docker inspect` and the
 * process environment.
 */
export function resolveSecretFiles(source: NodeJS.ProcessEnv): ResolvedSecretFiles {
  const env: NodeJS.ProcessEnv = { ...source };
  const issues: { path: string[]; message: string }[] = [];

  for (const [key, value] of Object.entries(source)) {
    if (!key.endsWith('_FILE') || !value) continue;
    const baseKey = key.slice(0, -'_FILE'.length);
    if (source[baseKey]) continue; // Direct value wins over the file.

    try {
      env[baseKey] = readFileSync(value, 'utf8').trim();
    } catch (err) {
      issues.push({
        path: [baseKey],
        message: `could not read ${key} (${(err as Error).message})`,
      });
    }
  }

  return { env, issues };
}
