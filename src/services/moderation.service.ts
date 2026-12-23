import type { Pool, PoolClient } from 'pg';

export type ModerationEntityType = 'folder' | 'portfolio' | 'template';
export type ModerationState = 'hidden' | 'flagged';

export interface ModerationEntry {
  entityType: ModerationEntityType;
  entityKey: string;
  state: ModerationState;
  reason: string | null;
  actor: string;
  updatedAt: Date;
}

export interface ModerationAuditEntry {
  entityType: ModerationEntityType;
  entityKey: string;
  action: 'set' | 'clear';
  state: ModerationState | null;
  reason: string | null;
  actor: string;
  createdAt: Date;
}

/**
 * Operator moderation state. It is kept apart from the read model, so
 * re-indexing never overwrites it, and every change adds an audit row.
 */
export class ModerationService {
  constructor(private readonly db: Pick<Pool, 'connect' | 'query'>) {}

  async setModeration(
    entityType: ModerationEntityType,
    entityKey: string,
    state: ModerationState,
    reason: string,
    actor: string
  ): Promise<void> {
    await this.inTransaction(async (client) => {
      await client.query(
        `INSERT INTO moderation (entity_type, entity_key, state, reason, actor)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (entity_type, entity_key) DO UPDATE SET
           state = EXCLUDED.state, reason = EXCLUDED.reason, actor = EXCLUDED.actor, updated_at = NOW()`,
        [entityType, entityKey, state, reason, actor]
      );
      await this.audit(client, [entityType, entityKey, 'set', state, reason, actor]);
    });
  }

  async clearModeration(
    entityType: ModerationEntityType,
    entityKey: string,
    actor: string,
    reason?: string
  ): Promise<void> {
    await this.inTransaction(async (client) => {
      await client.query('DELETE FROM moderation WHERE entity_type = $1 AND entity_key = $2', [
        entityType,
        entityKey,
      ]);
      await this.audit(client, [entityType, entityKey, 'clear', null, reason ?? null, actor]);
    });
  }

  async listModeration(entityType?: ModerationEntityType): Promise<ModerationEntry[]> {
    const { rows } = await this.db.query<ModerationEntry>(
      `SELECT entity_type AS "entityType", entity_key AS "entityKey", state, reason, actor,
              updated_at AS "updatedAt"
         FROM moderation
        WHERE $1::text IS NULL OR entity_type = $1
        ORDER BY updated_at DESC, entity_key`,
      [entityType ?? null]
    );
    return rows;
  }

  async listAudit(entityType?: ModerationEntityType, entityKey?: string): Promise<ModerationAuditEntry[]> {
    const { rows } = await this.db.query<ModerationAuditEntry>(
      `SELECT entity_type AS "entityType", entity_key AS "entityKey", action, state, reason, actor,
              created_at AS "createdAt"
         FROM moderation_audit
        WHERE ($1::text IS NULL OR entity_type = $1) AND ($2::text IS NULL OR entity_key = $2)
        ORDER BY id DESC`,
      [entityType ?? null, entityKey ?? null]
    );
    return rows;
  }

  private async audit(client: PoolClient, values: Array<string | null>): Promise<void> {
    await client.query(
      `INSERT INTO moderation_audit (entity_type, entity_key, action, state, reason, actor)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      values
    );
  }

  private async inTransaction(fn: (client: PoolClient) => Promise<void>): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await fn(client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
