import type { PoolClient } from 'pg';
import { CID } from 'multiformats/cid';
import { base32 } from 'multiformats/bases/base32';
import type { DecodedEvent } from './decode';
import { normaliseCid } from '../services/cid';
import { indexFolderSkeleton } from '../services/confusables';

export type Queryable = Pick<PoolClient, 'query'>;

export interface NormalisedCid {
  /** Canonical CIDv1 base32 form, or null when the input isn't a parseable CID. */
  cid: string | null;
  /** The original string exactly as stored on-chain. */
  raw: string;
  valid: boolean;
}

/**
 * Normalise an arbitrary CID string to canonical CIDv1 base32. CIDv0 (`Qm...`)
 * and other multibase encodings of the same content collapse to one form so
 * equality checks across the read model are encoding-independent. Unparseable
 * strings are flagged rather than rejected.
 */
export function normaliseCid(raw: string): NormalisedCid {
  try {
    const cid = CID.parse(raw);
    return { cid: cid.toV1().toString(base32), raw, valid: true };
  } catch {
    return { cid: null, raw, valid: false };
  }
}

/**
 * Ledger of the event currently being applied. Set by applyEvent so the
 * validity-range helpers below can close/open ranges without threading the
 * ledger through every call site.
 */
/**
 * Close the open validity range for an entity and open a new one starting at
 * `ledger`. Ranges are half-open `[from_ledger, to_ledger)`. The close is a
 * no-op when the open range already starts at `ledger` (replay of the same
 * event), and the insert is an upsert keyed on `(entity, from_ledger)` so a
 * cursor rewind converges instead of duplicating rows.
 */
async function openRange(
  db: Queryable,
  table: 'folder_versions' | 'portfolio_versions' | 'template_versions',
  keyColumn: 'owner' | 'id',
  key: string,
  ledger: number,
  columns: string[],
  values: unknown[]
): Promise<void> {
  await db.query(
    `UPDATE ${table} SET to_ledger = $2
     WHERE ${keyColumn} = $1 AND to_ledger IS NULL AND from_ledger < $2`,
    [key, ledger]
  );
  const allColumns = [keyColumn, 'from_ledger', 'to_ledger', ...columns];
  const placeholders = allColumns.map((_, i) => `$${i + 1}`).join(', ');
  const updates = columns.map((c) => `${c} = EXCLUDED.${c}`).join(', ');
  await db.query(
    `INSERT INTO ${table} (${allColumns.join(', ')}) VALUES (${placeholders})
     ON CONFLICT (${keyColumn}, from_ledger) DO UPDATE SET ${updates}`,
    [key, ledger, null, ...values]
  );
}

/**
 * Outcome of applying one event. `orphaned` means the event updates a row that
 * does not exist yet (the indexer started partway through history, or the
 * parent event is later in the same page); it is stored and re-applied when the
 * parent row arrives.
 */
export type ApplyOutcome = 'applied' | 'orphaned';

/**
 * Surrogate keys (CDN cache tags) for the read model rows an event touches.
 * The indexer purges these after the page commits; the API sends the same
 * keys in `Surrogate-Key` / `Cache-Tag` headers (see docs/api.md).
 */
export function cacheTagsFor(event: DecodedEvent): string[] {
  switch (event.topic) {
    case 'init':
    case 'adm_add':
    case 'adm_rm':
      return [];
    case 'folder_cl':
      return [`folder:${event.owner}`, `folder-name:${event.folderName}`];
    case 'tmpl_reg':
      return [`template:${event.templateId}`, 'templates'];
    case 'tmpl_set':
      return [`folder:${event.owner}`, `portfolio:${event.owner}`, `template:${event.templateId}`];
    case 'port_mint':
      return [`portfolio:${event.owner}`, `folder:${event.owner}`, `template:${event.templateId}`];
    case 'port_upd':
      return [`portfolio:${event.owner}`];
    case 'port_transfer':
      return [`portfolio:${event.tokenId}`, `portfolio-owner:${event.from}`, `portfolio-owner:${event.to}`];
  }
}

/**
 * Apply one decoded contract event to the read model. Runs inside the page
 * transaction (see processPage); `at` is the ledger close time of the event.
 * Each event id is applied at most once, so handlers don't need to be
 * idempotent on their own, but they are written as upserts anyway so a manual
 * cursor rewind (docs/operations.md) converges to the same state.
 */
export async function applyEvent(
  db: Queryable,
  event: DecodedEvent,
  at: Date,
  metadata: { eventId: string; ledger: number }
): Promise<void> {
  switch (event.topic) {
    case 'init':
      await db.query(
        'INSERT INTO admins (address, added_at, last_event_id) VALUES ($1, $2, $3) ON CONFLICT (address) DO UPDATE SET added_at = EXCLUDED.added_at, removed_at = NULL, last_event_id = EXCLUDED.last_event_id',
        [event.admin, at, metadata.eventId]
      );
      return;

    case 'adm_add':
      await db.query(
        'INSERT INTO admins (address, added_at, last_event_id) VALUES ($1, $2, $3) ON CONFLICT (address) DO UPDATE SET added_at = EXCLUDED.added_at, removed_at = NULL, last_event_id = EXCLUDED.last_event_id',
        [event.newAdmin, at, metadata.eventId]
      );
      return;

    case 'adm_rm':
      await db.query('UPDATE admins SET removed_at = $2, last_event_id = $3 WHERE address = $1', [event.target, at, metadata.eventId]);
      return;

    case 'folder_cl':
      // A name belongs to exactly one owner: drop it from any previous owner
      // (and record the move) before the claiming owner takes it.
      await db.query(
        `INSERT INTO folder_name_history (name, owner, claimed_at)
         SELECT name, owner, claimed_at FROM folders WHERE name = $1 AND owner <> $2
         ON CONFLICT (name, owner, claimed_at) DO NOTHING`,
        [event.folderName, event.owner]
      );
      await db.query('DELETE FROM folders WHERE name = $1 AND owner <> $2', [
        event.folderName,
        event.owner,
      ]);
      await db.query(
        `INSERT INTO folders (owner, name, claimed_at, updated_at, last_event_id) VALUES ($1, $2, $3, $3, $4)
         ON CONFLICT (owner) DO UPDATE
           SET name = EXCLUDED.name, claimed_at = EXCLUDED.claimed_at,
               updated_at = EXCLUDED.updated_at, last_event_id = EXCLUDED.last_event_id`,
        [event.owner, event.folderName, at, metadata.eventId]
      );
      await indexFolderSkeleton(db, event.owner, event.folderName);
      await openRange(db, 'folder_versions', 'owner', event.owner, event.ledger, ['name'], [
        event.folderName,
      ]);
      return;

    case 'tmpl_reg':
      await db.query(
        `INSERT INTO templates (id, metadata_uri, creator, registered_at, last_event_id, from_ledger, to_ledger)
         VALUES ($1, $2, $3, $4, $5, $6, NULL)
         ON CONFLICT (id) DO UPDATE SET metadata_uri = EXCLUDED.metadata_uri,
           creator = EXCLUDED.creator, registered_at = EXCLUDED.registered_at,
           last_event_id = EXCLUDED.last_event_id`,
        [event.templateId, event.metadataUri, event.creator, at, metadata.eventId, metadata.ledger]
      );
      // Dense, replay-stable version number: count of prior versions + 1.
      await db.query(
        `INSERT INTO template_versions
           (id, version, metadata_uri, creator, event_id, at, from_ledger, to_ledger)
         VALUES (
           $1,
           (SELECT COALESCE(MAX(version), 0) + 1 FROM template_versions WHERE id = $1),
           $2, $3, $4, $5, $6, NULL)
         ON CONFLICT (id, version) DO UPDATE
           SET metadata_uri = EXCLUDED.metadata_uri, creator = EXCLUDED.creator,
               event_id = EXCLUDED.event_id, at = EXCLUDED.at,
               from_ledger = EXCLUDED.from_ledger, to_ledger = NULL`,
        [event.templateId, event.metadataUri, event.creator, metadata.eventId, at, metadata.ledger]
      );
      await openRange(
        db,
        'template_versions',
        'id',
        String(event.templateId),
        metadata.ledger,
        ['metadata_uri', 'creator', 'event_id', 'at'],
        [event.metadataUri, event.creator, metadata.eventId, at]
      );
      return;

    case 'tmpl_set': {
      // set_user_template also re-points an already-minted portfolio.
      await db.query('UPDATE folders SET template_id = $2, updated_at = $3, last_event_id = $4 WHERE owner = $1', [
        event.owner,
        event.templateId,
        at,
        metadata.eventId,
      ]);
      await db.query('UPDATE portfolios SET template_id = $2, updated_at = $3, last_event_id = $4 WHERE owner = $1', [
        event.owner,
        event.templateId,
        at,
        metadata.eventId,
      ]);
      await openRange(db, 'folder_versions', 'owner', event.owner, metadata.ledger, ['template_id'], [
        event.templateId,
      ]);
      await openRange(
        db,
        'portfolio_versions',
        'owner',
        event.owner,
        metadata.ledger,
        ['template_id'],
        [event.templateId]
      );
      return;
    }

    case 'port_mint': {
      // mint_portfolio also sets the owner's selected template.
      const cid = normaliseCid(event.ipfsCid);
      await db.query(
        `INSERT INTO portfolios
           (owner, template_id, ipfs_cid, ipfs_cid_raw, cid_valid, minted_at, updated_at, last_event_id)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7)
         ON CONFLICT (owner) DO UPDATE
           SET template_id = EXCLUDED.template_id, ipfs_cid = EXCLUDED.ipfs_cid,
               ipfs_cid_raw = EXCLUDED.ipfs_cid_raw, cid_valid = EXCLUDED.cid_valid,
               updated_at = EXCLUDED.updated_at, last_event_id = EXCLUDED.last_event_id`,
        [event.owner, event.templateId, cid.cid, cid.raw, cid.valid, at, metadata.eventId]
      );
      await db.query('UPDATE folders SET template_id = $2, updated_at = $3, last_event_id = $4 WHERE owner = $1', [
        event.owner,
        event.templateId,
        at,
        metadata.eventId,
      ]);
      await db.query(
        `INSERT INTO portfolio_versions
           (owner, version, ipfs_cid, ipfs_cid_raw, cid_valid, cid_normalized, template_id, event_id, at, from_ledger, to_ledger)
         VALUES (
           $1,
           (SELECT COALESCE(MAX(version), 0) + 1 FROM portfolio_versions WHERE owner = $1),
           $2, $3, $4, $2, $5, $6, $7, $8, NULL)
         ON CONFLICT (owner, version) DO UPDATE
           SET ipfs_cid = EXCLUDED.ipfs_cid, ipfs_cid_raw = EXCLUDED.ipfs_cid_raw,
               cid_valid = EXCLUDED.cid_valid, cid_normalized = EXCLUDED.cid_normalized,
               template_id = EXCLUDED.template_id,
               event_id = EXCLUDED.event_id, at = EXCLUDED.at,
               from_ledger = EXCLUDED.from_ledger, to_ledger = NULL`,
        [event.owner, cid.cid, cid.raw, cid.valid, event.templateId, metadata.eventId, at, metadata.ledger]
      );
      await openRange(
        db,
        'portfolio_versions',
        'owner',
        event.owner,
        metadata.ledger,
        ['ipfs_cid', 'ipfs_cid_raw', 'cid_valid', 'cid_normalized', 'template_id', 'event_id', 'at'],
        [cid.cid, cid.raw, cid.valid, cid.cid, event.templateId, metadata.eventId, at]
      );
      await openRange(db, 'folder_versions', 'owner', event.owner, metadata.ledger, ['template_id'], [
        event.templateId,
      ]);
      return;
    }

    case 'port_upd': {
      const cid = normaliseCid(event.ipfsCid);
      await db.query('UPDATE portfolios SET ipfs_cid = $2, ipfs_cid_raw = $3, cid_valid = $4, cid_normalized = $2, updated_at = $5, last_event_id = $6 WHERE owner = $1', [
        event.owner,
        cid.cid,
        cid.raw,
        cid.valid,
        at,
        metadata.eventId,
      ]);
      await db.query(
        `INSERT INTO portfolio_versions
           (owner, version, ipfs_cid, ipfs_cid_raw, cid_valid, cid_normalized, template_id, event_id, at, from_ledger, to_ledger)
         VALUES (
           $1,
           (SELECT COALESCE(MAX(version), 0) + 1 FROM portfolio_versions WHERE owner = $1),
           $2,
           $3, $4, $2,
           (SELECT template_id FROM portfolios WHERE owner = $1),
           $5, $6, $7, NULL)
         ON CONFLICT (owner, version) DO UPDATE
           SET ipfs_cid = EXCLUDED.ipfs_cid, ipfs_cid_raw = EXCLUDED.ipfs_cid_raw,
               cid_valid = EXCLUDED.cid_valid, cid_normalized = EXCLUDED.cid_normalized,
               template_id = EXCLUDED.template_id,
               event_id = EXCLUDED.event_id, at = EXCLUDED.at,
               from_ledger = EXCLUDED.from_ledger, to_ledger = NULL`,
        [event.owner, cid.cid, cid.raw, cid.valid, metadata.eventId, at, metadata.ledger]
      );
      await openRange(
        db,
        'portfolio_versions',
        'owner',
        event.owner,
        metadata.ledger,
        ['ipfs_cid', 'ipfs_cid_raw', 'cid_valid', 'cid_normalized', 'event_id', 'at'],
        [cid.cid, cid.raw, cid.valid, cid.cid, metadata.eventId, at]
      );
      return;
    }

    default: {
      // Exhaustiveness check: if a new topic is added to DecodedEvent without a
      // handler above, `event` is no longer `never` here and this fails to compile.
      const unhandled: never = event;
      throw new Error(`unhandled event topic: ${JSON.stringify(unhandled)}`);
    }
  }
}
