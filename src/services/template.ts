import pool from '../db/client';
import { Template } from '../types';
import { CacheTags, coalesce, readKey } from '../cache';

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

const COALESCE_OPTIONS = { tags: [CacheTags.Templates] };

/** Concurrent identical calls share one query. */
export function listTemplates(network?: string): Promise<Template[]> {
  return coalesce(
    readKey('templates', network),
    async () => {
      const { rows } = await pool.query<TemplateRow>(LIST_TEMPLATES_SQL);
      return rows.map(mapTemplate);
    },
    COALESCE_OPTIONS
  );
}

/** Concurrent identical calls share one query; `atLedger` and `network` keep different reads apart. */
export function getTemplate(id: number, atLedger?: number, network?: string): Promise<Template | null> {
  return coalesce(
    readKey('templates/id', network, id, atLedger),
    async () => {
      const { rows } = await pool.query<TemplateRow>(GET_TEMPLATE_SQL, [id]);
      const row = rows[0];
      return row ? mapTemplate(row) : null;
    },
    COALESCE_OPTIONS
  );
}
