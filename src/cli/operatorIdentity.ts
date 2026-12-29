/**
 * Operator identity for mutating CLI commands (issue #388).
 *
 * In production the audit actor must be the authenticated Postgres login role
 * (`SESSION_USER`), never a value supplied by the operator via env vars or
 * flags. Outside production the legacy env/flag attribution is still accepted
 * so local development keeps working.
 */

export function isProductionMode(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Resolve the audit actor for a mutating command.
 *
 * @param pool      Pool used by the command (a connection is checked out to
 *                  read `SESSION_USER`).
 * @param requested Actor supplied by the operator (flag or env). Ignored in
 *                  production.
 */
export async function resolveAuditActor(
  pool: { query: (sql: string) => Promise<{ rows: Array<{ session_user?: string }> }> },
  requested?: string,
): Promise<string> {
  if (isProductionMode()) {
    const result = await pool.query('SELECT SESSION_USER AS session_user');
    const sessionUser = result.rows[0]?.session_user;
    if (!sessionUser || sessionUser.trim().length === 0) {
      throw new Error('Unable to determine SESSION_USER for audit attribution.');
    }
    return sessionUser.trim();
  }

  const actor = requested?.trim();
  if (!actor) {
    throw new Error(
      'An actor is required. Pass --actor/--by or set the actor environment variable.',
    );
  }
  return actor;
}

/**
 * Print the SQL effects a mutating command would apply, without executing it.
 */
export function printDryRun(description: string, statements: string[]): void {
  // eslint-disable-next-line no-console
  console.log(`[dry-run] ${description}`);
  for (const statement of statements) {
    // eslint-disable-next-line no-console
    console.log(`  ${statement}`);
  }
}
