import pool from '../db/client';
import { Template } from '../types';
import type { Pool } from 'pg';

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

export type TemplateService = {
  listTemplates(): Promise<Template[]>;
  getTemplate(id: number): Promise<Template | null>;
};

export function createTemplateService(deps: { db: Pick<Pool, 'query'> }): TemplateService {
  return {
    async listTemplates() {
      const { rows } = await deps.db.query<TemplateRow>(`SELECT ${COLUMNS} FROM templates ORDER BY id`);
      return rows.map(mapTemplate);
    },
    async getTemplate(id) {
      const { rows } = await deps.db.query<TemplateRow>(`SELECT ${COLUMNS} FROM templates WHERE id = $1`, [
        id,
      ]);
      return rows[0] ? mapTemplate(rows[0]) : null;
    },
  };
}

/** Module-level singletons backed by the shared pool (preserves existing imports). */
export async function listTemplates(): Promise<Template[]> {
  const { rows } = await pool.query<TemplateRow>(`SELECT ${COLUMNS} FROM templates ORDER BY id`);
  return rows.map(mapTemplate);
}

export async function getTemplate(id: number): Promise<Template | null> {
  const { rows } = await pool.query<TemplateRow>(`SELECT ${COLUMNS} FROM templates WHERE id = $1`, [id]);
  return rows[0] ? mapTemplate(rows[0]) : null;
}
