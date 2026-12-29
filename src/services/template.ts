import type { Pool } from 'pg';
import { Template } from '../types';
import pool from '../db/client';
import { assertIndexedLedger } from './ledgerRange';

type TemplateRow = {
  id: string; // BIGINT comes back as a string
  metadata_uri: string;
  creator: string | null;
  registered_at: Date;
};

function mapTemplate(row: TemplateRow): Template {
  return {
    id: Number(row.id),
    metadataUri: row.metadata_uri,
    creator: row.creator,
    registeredAt: row.registered_at,
  };
}

const COLUMNS = 'id, metadata_uri, creator, registered_at';

// Hot SQL paths, exported as named constants so query-plan regression tests
// can run EXPLAIN against the exact statements used in production.
export const LIST_TEMPLATES_SQL = `SELECT ${COLUMNS} FROM templates ORDER BY id`;
export const GET_TEMPLATE_SQL = `SELECT ${COLUMNS} FROM templates WHERE id = $1`;

const TEMPLATE_AT_LEDGER_SQL = `
  SELECT id, metadata_uri, creator, at AS registered_at
    FROM template_versions
   WHERE id = $1
     AND from_ledger <= $2
     AND (to_ledger IS NULL OR to_ledger > $2)
   ORDER BY version DESC
   LIMIT 1`;

export interface TemplateService {
  listTemplates(): Promise<Template[]>;
  getTemplate(id: number, atLedger?: number): Promise<Template | null>;
}

export function createTemplateService({ db }: { db: Pick<Pool, 'query'> }): TemplateService {
  return {
    async listTemplates() {
      const { rows } = await db.query<TemplateRow>(LIST_TEMPLATES_SQL);
      return rows.map(mapTemplate);
    },
    async getTemplate(id, atLedger) {
      if (atLedger !== undefined) await assertIndexedLedger(db, atLedger);
      const { rows } =
        atLedger === undefined
          ? await db.query<TemplateRow>(GET_TEMPLATE_SQL, [id])
          : await db.query<TemplateRow>(TEMPLATE_AT_LEDGER_SQL, [id, atLedger]);
      return rows[0] ? mapTemplate(rows[0]) : null;
    },
  };
}

/** Service on the process-wide pool, for callers outside the composition root. */
export const { listTemplates, getTemplate } = createTemplateService({ db: pool });
