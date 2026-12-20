import pool from '../db/client';
import { Folder } from '../types';
import type { Pool } from 'pg';

type FolderRow = {
  owner: string;
  name: string;
  template_id: string | null;
  claimed_at: Date;
  updated_at: Date;
};

function mapFolder(row: FolderRow): Folder {
  return {
    owner: row.owner,
    name: row.name,
    templateId: row.template_id === null ? null : Number(row.template_id),
    claimedAt: row.claimed_at,
    updatedAt: row.updated_at,
  };
}

const COLUMNS = 'owner, name, template_id, claimed_at, updated_at';

export type FolderService = {
  getFolderByAddress(owner: string): Promise<Folder | null>;
  getFolderByName(name: string): Promise<Folder | null>;
};

export function createFolderService(deps: { db: Pick<Pool, 'query'> }): FolderService {
  return {
    async getFolderByAddress(owner) {
      const { rows } = await deps.db.query<FolderRow>(`SELECT ${COLUMNS} FROM folders WHERE owner = $1`, [
        owner,
      ]);
      return rows[0] ? mapFolder(rows[0]) : null;
    },
    async getFolderByName(name) {
      const { rows } = await deps.db.query<FolderRow>(`SELECT ${COLUMNS} FROM folders WHERE name = $1`, [
        name,
      ]);
      return rows[0] ? mapFolder(rows[0]) : null;
    },
  };
}

/** Module-level singleton backed by the shared pool (preserves existing imports). */
export async function getFolderByAddress(owner: string): Promise<Folder | null> {
  const { rows } = await pool.query<FolderRow>(`SELECT ${COLUMNS} FROM folders WHERE owner = $1`, [owner]);
  return rows[0] ? mapFolder(rows[0]) : null;
}

export async function getFolderByName(name: string): Promise<Folder | null> {
  const { rows } = await pool.query<FolderRow>(`SELECT ${COLUMNS} FROM folders WHERE name = $1`, [name]);
  return rows[0] ? mapFolder(rows[0]) : null;
}
