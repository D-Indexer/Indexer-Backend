import { createHash } from 'node:crypto';
import { Command } from 'commander';
import { Pool, PoolClient } from 'pg';

/**
 * Privacy tooling for off-chain personal data (issue #427).
 *
 * Provides:
 *   folderctl privacy export --subject <ip|account|email>
 *   folderctl privacy erase  --subject <ip|account|email>
 *
 * Erasure runs in a single audited transaction that deletes or pseudonymises
 * matching off-chain rows across every inventoried table and writes an audit
 * entry (subject hash, tables touched, counts, timestamp) without storing the
 * erased values. Unpinning content is a separate explicit step and is never
 * performed automatically, because the CID may be referenced on-chain.
 */

export type SubjectKind = 'ip' | 'account' | 'email';

export interface Subject {
  kind: SubjectKind;
  value: string;
}

export interface TableInventory {
  /** Table name in the database. */
  table: string;
  /** Columns holding personal data that may match a subject. */
  columns: string[];
  /** Columns that must be pseudonymised (or deleted) on erasure. */
  piiColumns: string[];
  /** Whether rows are deleted outright rather than pseudonymised. */
  deleteOnErase: boolean;
  /** Whether the table holds IP-bearing rows subject to retention expiry. */
  ipBearing: boolean;
  /** Optional description for the data map. */
  description: string;
}

/**
 * Data map of every table holding off-chain personal data.
 * Keep in sync with docs/operations.md.
 */
export const PERSONAL_DATA_INVENTORY: TableInventory[] = [
  {
    table: 'request_logs',
    columns: ['ip_address', 'account', 'email'],
    piiColumns: ['ip_address', 'account', 'email'],
    deleteOnErase: true,
    ipBearing: true,
    description: 'HTTP request logs including client IP addresses.',
  },
  {
    table: 'upload_records',
    columns: ['uploader_ip', 'uploader_account', 'filename'],
    piiColumns: ['uploader_ip', 'uploader_account', 'filename'],
    deleteOnErase: false,
    ipBearing: true,
    description: 'Upload records with uploader IP/account and filenames.',
  },
  {
    table: 'quota_records',
    columns: ['account', 'ip_address'],
    piiColumns: ['account', 'ip_address'],
    deleteOnErase: false,
    ipBearing: true,
    description: 'Quota accounting records keyed by account or IP.',
  },
  {
    table: 'abuse_records',
    columns: ['account', 'ip_address', 'email'],
    piiColumns: ['account', 'ip_address', 'email'],
    deleteOnErase: false,
    ipBearing: true,
    description: 'Abuse reports and rate-limit records.',
  },
  {
    table: 'api_keys',
    columns: ['contact_email', 'contact_account'],
    piiColumns: ['contact_email', 'contact_account'],
    deleteOnErase: false,
    ipBearing: false,
    description: 'API-key contact details.',
  },
  {
    table: 'webhook_subscribers',
    columns: ['contact_email', 'contact_account', 'callback_ip'],
    piiColumns: ['contact_email', 'contact_account', 'callback_ip'],
    deleteOnErase: false,
    ipBearing: true,
    description: 'Webhook subscriber contact and callback details.',
  },
];

export const PSEUDONYM_PREFIX = 'erased:';

export const DEFAULT_RETENTION_DAYS = 30;

export interface PrivacyAuditEntry {
  subjectHash: string;
  subjectKind: SubjectKind;
  action: 'export' | 'erase';
  tablesTouched: Record<string, number>;
  timestamp: string;
}

export interface ExportReport {
  subjectKind: SubjectKind;
  subjectHash: string;
  generatedAt: string;
  tables: Record<string, Record<string, unknown>[]>;
  totalRows: number;
}

export interface EraseReport {
  subjectKind: SubjectKind;
  subjectHash: string;
  erasedAt: string;
  tablesTouched: Record<string, number>;
  totalRows: number;
  auditId: number | string | null;
  unpinRequired: boolean;
}

export interface RetentionReport {
  retentionDays: number;
  cutoff: string;
  tablesTouched: Record<string, number>;
  totalRows: number;
}

export function parseSubject(raw: string): Subject {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('Subject must be a non-empty <ip|account|email> value');
  }
  const value = raw.trim();
  if (value.includes('@')) {
    return { kind: 'email', value: value.toLowerCase() };
  }
  if (isIpAddress(value)) {
    return { kind: 'ip', value };
  }
  return { kind: 'account', value };
}

export function isIpAddress(value: string): boolean {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  const m = v4.exec(value);
  if (m) {
    return m.slice(1).every((octet) => Number(octet) >= 0 && Number(octet) <= 255);
  }
  // IPv6 (loose check: contains at least two colons and only hex/colon/dot chars)
  return value.includes(':') && value.split(':').length >= 3 && /^[0-9a-fA-F:.]+$/.test(value);
}

export function hashSubject(subject: Subject): string {
  return createHash('sha256')
    .update(`${subject.kind}:${subject.value}`)
    .digest('hex');
}

export function pseudonymFor(subject: Subject): string {
  return `${PSEUDONYM_PREFIX}${hashSubject(subject).slice(0, 16)}`;
}

function quoteIdent(ident: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ident)) {
    throw new Error(`Invalid SQL identifier: ${ident}`);
  }
  return `"${ident}"`;
}

function matchingColumnsFor(entry: TableInventory, subject: Subject): string[] {
  const kindColumns: Record<SubjectKind, string[]> = {
    ip: entry.columns.filter((c) => /ip/i.test(c)),
    account: entry.columns.filter((c) => /account|uploader|user/i.test(c)),
    email: entry.columns.filter((c) => /email/i.test(c)),
  };
  const cols = kindColumns[subject.kind];
  return cols.length > 0 ? cols : entry.columns;
}

function buildWhereClause(
  columns: string[],
  subject: Subject,
  params: unknown[],
): string {
  const clauses: string[] = [];
  for (const col of columns) {
    params.push(subject.value);
    const idx = params.length;
    if (subject.kind === 'email') {
      clauses.push(`LOWER(${quoteIdent(col)}::text) = LOWER($${idx})`);
    } else {
      clauses.push(`${quoteIdent(col)}::text = $${idx}`);
    }
  }
  return clauses.join(' OR ');
}

export async function exportSubject(
  pool: Pool,
  subject: Subject,
): Promise<ExportReport> {
  const tables: Record<string, Record<string, unknown>[]> = {};
  let totalRows = 0;

  for (const entry of PERSONAL_DATA_INVENTORY) {
    const columns = matchingColumnsFor(entry, subject);
    const params: unknown[] = [];
    const where = buildWhereClause(columns, subject, params);
    const sql = `SELECT * FROM ${quoteIdent(entry.table)} WHERE ${where} ORDER BY 1`;
    const result = await pool.query(sql, params);
    tables[entry.table] = result.rows as Record<string, unknown>[];
    totalRows += result.rowCount ?? result.rows.length;
  }

  return {
    subjectKind: subject.kind,
    subjectHash: hashSubject(subject),
    generatedAt: new Date().toISOString(),
    tables,
    totalRows,
  };
}

async function ensureAuditTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS privacy_audit_log (
      id BIGSERIAL PRIMARY KEY,
      subject_hash TEXT NOT NULL,
      subject_kind TEXT NOT NULL,
      action TEXT NOT NULL,
      tables_touched JSONB NOT NULL DEFAULT '{}'::jsonb,
      total_rows INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

export async function eraseSubject(
  pool: Pool,
  subject: Subject,
): Promise<EraseReport> {
  const subjectHash = hashSubject(subject);
  const pseudonym = pseudonymFor(subject);
  const tablesTouched: Record<string, number> = {};
  let totalRows = 0;
  let auditId: number | string | null = null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureAuditTable(client);

    for (const entry of PERSONAL_DATA_INVENTORY) {
      const columns = matchingColumnsFor(entry, subject);
      const params: unknown[] = [];
      const where = buildWhereClause(columns, subject, params);

      let sql: string;
      if (entry.deleteOnErase) {
        sql = `DELETE FROM ${quoteIdent(entry.table)} WHERE ${where}`;
      } else {
        const setClauses = entry.piiColumns.map((col) => {
          params.push(pseudonym);
          return `${quoteIdent(col)} = $${params.length}`;
        });
        sql = `UPDATE ${quoteIdent(entry.table)} SET ${setClauses.join(', ')} WHERE ${where}`;
      }

      const result = await client.query(sql, params);
      const count = result.rowCount ?? 0;
      tablesTouched[entry.table] = count;
      totalRows += count;
    }

    const auditResult = await client.query(
      `INSERT INTO privacy_audit_log
         (subject_hash, subject_kind, action, tables_touched, total_rows)
       VALUES ($1, $2, 'erase', $3::jsonb, $4)
       RETURNING id`,
      [subjectHash, subject.kind, JSON.stringify(tablesTouched), totalRows],
    );
    auditId = auditResult.rows[0]?.id ?? null;

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    subjectKind: subject.kind,
    subjectHash,
    erasedAt: new Date().toISOString(),
    tablesTouched,
    totalRows,
    auditId,
    unpinRequired: true,
  };
}

export async function expireIpBearingRows(
  pool: Pool,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
): Promise<RetentionReport> {
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new Error('Retention period must be a non-negative number of days');
  }
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const tablesTouched: Record<string, number> = {};
  let totalRows = 0;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const entry of PERSONAL_DATA_INVENTORY) {
      if (!entry.ipBearing) continue;
      const ipColumns = entry.columns.filter((c) => /ip/i.test(c));
      if (ipColumns.length === 0) continue;

      const params: unknown[] = [cutoff.toISOString()];
      const setClauses = ipColumns.map((col) => {
        params.push(null);
        return `${quoteIdent(col)} = $${params.length}`;
      });
      const sql = `UPDATE ${quoteIdent(entry.table)}
                   SET ${setClauses.join(', ')}
                   WHERE created_at < $1::timestamptz
                     AND (${ipColumns.map((c) => `${quoteIdent(c)} IS NOT NULL`).join(' OR ')})`;
      const result = await client.query(sql, params);
      const count = result.rowCount ?? 0;
      tablesTouched[entry.table] = count;
      totalRows += count;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    retentionDays,
    cutoff: cutoff.toISOString(),
    tablesTouched,
    totalRows,
  };
}

function createPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL must be set to use privacy commands');
  }
  return new Pool({ connectionString });
}

export function registerPrivacyCommands(program: Command): void {
  const privacy = program
    .command('privacy')
    .description('Export or erase off-chain personal data for a subject');

  privacy
    .command('export')
    .description('Export all inventoried personal data for a subject as JSON')
    .requiredOption('--subject <value>', 'Subject identifier: <ip|account|email>')
    .option('--json', 'Output JSON (default)', true)
    .action(async (opts: { subject: string }) => {
      const subject = parseSubject(opts.subject);
      const pool = createPool();
      try {
        const report = await exportSubject(pool, subject);
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } finally {
        await pool.end();
      }
    });

  privacy
    .command('erase')
    .description(
      'Delete or pseudonymise all inventoried personal data for a subject in one audited transaction',
    )
    .requiredOption('--subject <value>', 'Subject identifier: <ip|account|email>')
    .action(async (opts: { subject: string }) => {
      const subject = parseSubject(opts.subject);
      const pool = createPool();
      try {
        const report = await eraseSubject(pool, subject);
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        if (report.unpinRequired) {
          process.stderr.write(
            'Note: unpinning content is a separate explicit step and was not performed automatically.\n',
          );
        }
      } finally {
        await pool.end();
      }
    });

  privacy
    .command('expire')
    .description('Expire IP-bearing rows older than the retention period')
    .option(
      '--retention-days <days>',
      'Retention period in days',
      (v) => Number(v),
      Number(process.env.PRIVACY_RETENTION_DAYS ?? DEFAULT_RETENTION_DAYS),
    )
    .action(async (opts: { retentionDays: number }) => {
      const pool = createPool();
      try {
        const report = await expireIpBearingRows(pool, opts.retentionDays);
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } finally {
        await pool.end();
      }
    });
}

export default registerPrivacyCommands;