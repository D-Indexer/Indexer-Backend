import type { Pool } from 'pg';
import { Folder, Portfolio, Template } from '../types';
import { cache } from '../cache';
import { getFoldersByTemplateIds } from './folder';
import { getPortfoliosByTemplateIds } from './portfolio';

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

export async function listTemplates(): Promise<Template[]> {
  const { rows } = await pool.query<TemplateRow>(LIST_TEMPLATES_SQL);
  return rows.map(mapTemplate);
}

export async function getTemplate(id: number, minLedger?: number): Promise<Template | null> {
  const pool = await getReadPool(minLedger);
  const { rows } = await pool.query<TemplateRow>(`SELECT ${COLUMNS} FROM templates WHERE id = $1`, [id]);
  const row = rows[0];
  return row ? mapTemplate(row) : null;
}

export async function getTemplatesByIds(
  ids: readonly number[],
  db: Pick<Pool, 'query'> = pool,
): Promise<Map<number, Template>> {
  const unique = Array.from(new Set(ids));
  const map = new Map<number, Template>();
  if (unique.length === 0) return map;

  const { rows } = await db.query<TemplateRow>(
    `SELECT ${COLUMNS} FROM templates WHERE id = ANY($1)`,
    [unique],
  );
  for (const row of rows) {
    const template = mapTemplate(row);
    map.set(template.id, template);
  }
  return map;
}

export type ExpandedTemplate = Template & {
  folders?: Folder[];
  portfolios?: Portfolio[];
};

/**
 * Batch-expand related resources (`folders`, `portfolios`) for a list of
 * templates using `WHERE template_id = ANY($1)` queries (never N+1).
 */
export async function expandTemplates(
  templates: readonly Template[],
  include: readonly string[],
  db: Pick<Pool, 'query'> = pool,
): Promise<ExpandedTemplate[]> {
  if (templates.length === 0 || include.length === 0) {
    return templates.map((t) => ({ ...t }));
  }

  const includeSet = new Set(include);
  const ids = templates.map((t) => t.id);

  const [foldersByTemplateId, portfoliosByTemplateId] = await Promise.all([
    includeSet.has('folders')
      ? getFoldersByTemplateIds(ids, db)
      : Promise.resolve(new Map<number, Folder[]>()),
    includeSet.has('portfolios')
      ? getPortfoliosByTemplateIds(ids, db)
      : Promise.resolve(new Map<number, Portfolio[]>()),
  ]);

  return templates.map((template) => {
    const expanded: ExpandedTemplate = { ...template };
    if (includeSet.has('folders')) {
      expanded.folders = foldersByTemplateId.get(template.id) ?? [];
    }
    if (includeSet.has('portfolios')) {
      expanded.portfolios = portfoliosByTemplateId.get(template.id) ?? [];
    }
    return expanded;
  });
}
