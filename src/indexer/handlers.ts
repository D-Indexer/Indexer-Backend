import type { PoolClient } from 'pg';
import { CID } from 'multiformats/cid';
import { base32 } from 'multiformats/bases/base32';
import type { DecodedEvent } from './decode';

export type Queryable = Pick<PoolClient, 'query'>;

/**
 * Everything a handler needs to know about where its event came from. It is
 * passed explicitly to every handler, so two pages (or two contracts) can be
 * applied concurrently in one process without sharing state.
 */
export interface ApplyContext {
  /** The page transaction's client (see processPage). */
  db: Queryable;
  /** Stellar network the event was read from. */
  network: string;
  contractId: string;
  /** RPC event id (`<TOID>-<event index>`); unique per event. */
  eventId: string;
  ledger: number;
  /** Ledger close time of the event. */
  at: Date;
}

/**
 * Outcome of applying one event. `orphaned` means the event updates a row that
 * does not exist (the indexer started partway through history, or the parent
 * event was missed); it is stored and re-applied when the parent row arrives.
 */
export type ApplyOutcome = 'applied' | 'orphaned';

export type EventFor<T extends KnownTopic> = Extract<DecodedEvent, { topic: T }>;
export type Handler<T extends KnownTopic> = (ctx: ApplyContext, event: EventFor<T>) => Promise<ApplyOutcome>;

/** One handler per topic: a topic added to DecodedEvent without a handler doesn't compile. */
export type HandlerRegistry = { [T in KnownTopic]: Handler<T> };

/** An update that matched nothing has no parent row to apply to. */
function outcomeOf(...results: Array<{ rowCount: number | null }>): ApplyOutcome {
  return results.some((result) => (result.rowCount ?? 0) > 0) ? 'applied' : 'orphaned';
}

/** Append one row to the admin history. Idempotent on the event id. */
async function recordAdminChange(
  ctx: ApplyContext,
  action: 'init' | 'add' | 'remove',
  actor: string | null,
  target: string
): Promise<void> {
  await ctx.db.query(
    `INSERT INTO admin_changes (event_id, ledger, action, actor, target, at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (event_id) DO NOTHING`,
    [ctx.eventId, ctx.ledger, action, actor, target, ctx.at]
  );
}

/** Grant membership, or restore it after a removal. An active admin keeps its original grant. */
async function grantAdmin(ctx: ApplyContext, address: string, addedBy: string | null): Promise<void> {
  await ctx.db.query(
    `INSERT INTO admins (address, added_at, added_by, added_event_id, last_event_id)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (address) DO UPDATE
       SET added_at = EXCLUDED.added_at, added_by = EXCLUDED.added_by,
           added_event_id = EXCLUDED.added_event_id, removed_at = NULL,
           last_event_id = EXCLUDED.last_event_id
       WHERE admins.removed_at IS NOT NULL`,
    [address, ctx.at, addedBy, ctx.eventId]
  );
}

/**
 * Snapshot the owner's folder row into folder_versions. Ranges are half-open
 * `[from_ledger, to_ledger)`: the version covering this ledger is closed and a
 * new one opened. Several changes in one ledger collapse into one version.
 */
/**
 * Snapshot the owner's portfolio row as the next version. Versions are dense per
 * owner; an event that already produced one doesn't produce another.
 */
async function snapshotPortfolio(ctx: ApplyContext, owner: string): Promise<void> {
  await closePortfolioVersion(ctx, owner);
  await ctx.db.query(
    `INSERT INTO portfolio_versions
       (owner, version, ipfs_cid, ipfs_cid_raw, cid_valid, cid_normalized, template_id,
        event_id, at, from_ledger, to_ledger)
     SELECT p.owner,
            (SELECT COALESCE(MAX(version), 0) + 1 FROM portfolio_versions WHERE owner = $1),
            p.ipfs_cid, p.ipfs_cid_raw, p.cid_valid, p.cid_normalized, p.template_id,
            $2, $3, $4, NULL
       FROM portfolios p
      WHERE p.owner = $1
        AND NOT EXISTS (SELECT 1 FROM portfolio_versions WHERE owner = $1 AND event_id = $2)`,
    [owner, ctx.eventId, ctx.at, ctx.ledger]
  );
}

/** Snapshot the template row as the next version (see snapshotPortfolio). */
async function snapshotTemplate(ctx: ApplyContext, templateId: number): Promise<void> {
  await ctx.db.query(
    `UPDATE template_versions v SET to_ledger = $2
      WHERE v.id = $1 AND v.to_ledger IS NULL
        AND NOT EXISTS (SELECT 1 FROM template_versions r WHERE r.id = $1 AND r.event_id = $3)`,
    [templateId, ctx.ledger, ctx.eventId]
  );
  await ctx.db.query(
    `INSERT INTO template_versions
       (id, version, metadata_uri, creator, event_id, at, from_ledger, to_ledger)
     SELECT t.id,
            (SELECT COALESCE(MAX(version), 0) + 1 FROM template_versions WHERE id = $1),
            t.metadata_uri, t.creator, $2, $3, $4, NULL
       FROM templates t
      WHERE t.id = $1
        AND NOT EXISTS (SELECT 1 FROM template_versions WHERE id = $1 AND event_id = $2)`,
    [templateId, ctx.eventId, ctx.at, ctx.ledger]
  );
}

/**
 * Point the owner's folder at a template. `last_event_id` never moves backwards:
 * a re-applied orphan can be older than the claim it lands on.
 */
function setFolderTemplate(ctx: ApplyContext, owner: string, templateId: number) {
  return ctx.db.query(
    `UPDATE folders
        SET template_id = $2, updated_at = GREATEST(updated_at, $3),
            last_event_id = GREATEST(last_event_id COLLATE "C", $4 COLLATE "C")
      WHERE owner = $1`,
    [owner, templateId, ctx.at, ctx.eventId]
  );
}

const applyInit: Handler<'init'> = async (ctx, event) => {
  await recordAdminChange(ctx, 'init', null, event.admin);
  await grantAdmin(ctx, event.admin, null);
  return 'applied';
};

const applyAdminAdded: Handler<'adm_add'> = async (ctx, event) => {
  await recordAdminChange(ctx, 'add', event.admin, event.newAdmin);
  await grantAdmin(ctx, event.newAdmin, event.admin);
  return 'applied';
};

const applyAdminRemoved: Handler<'adm_rm'> = async (ctx, event) => {
  await recordAdminChange(ctx, 'remove', event.admin, event.target);
  return outcomeOf(
    await ctx.db.query(
      'UPDATE admins SET removed_at = $2, last_event_id = $3 WHERE address = $1 AND removed_at IS NULL',
      [event.target, ctx.at, ctx.eventId]
    )
  );
};

const applyFolderClaimed: Handler<'folder_cl'> = async (ctx, event) => {
  // A name belongs to exactly one owner: drop it from any previous owner
  // (and record the move) before the claiming owner takes it.
  await ctx.db.query(
    `INSERT INTO folder_name_history (name, owner, claimed_at)
     SELECT name, owner, claimed_at FROM folders WHERE name = $1 AND owner <> $2
     ON CONFLICT (name, owner, claimed_at) DO NOTHING`,
    [event.folderName, event.owner]
  );
  await ctx.db.query(
    `UPDATE folder_versions SET to_ledger = $3
      WHERE to_ledger IS NULL AND from_ledger < $3
        AND owner IN (SELECT owner FROM folders WHERE name = $1 AND owner <> $2)`,
    [event.folderName, event.owner, ctx.ledger]
  );
  await ctx.db.query('DELETE FROM folders WHERE name = $1 AND owner <> $2', [event.folderName, event.owner]);
  await ctx.db.query(
    `INSERT INTO folders (owner, name, claimed_at, updated_at, last_event_id, network, contract_id)
     VALUES ($1, $2, $3, $3, $4, $5, $6)
     ON CONFLICT (owner) DO UPDATE
       SET name = EXCLUDED.name, claimed_at = EXCLUDED.claimed_at, updated_at = EXCLUDED.updated_at,
           last_event_id = EXCLUDED.last_event_id, network = EXCLUDED.network,
           contract_id = EXCLUDED.contract_id`,
    [event.owner, event.folderName, ctx.at, ctx.eventId, ctx.network, ctx.contractId]
  );
  await snapshotFolder(ctx, event.owner);
  return 'applied';
};

const applyTemplateRegistered: Handler<'tmpl_reg'> = async (ctx, event) => {
  await ctx.db.query(
    `INSERT INTO templates (id, metadata_uri, creator, registered_at, last_event_id, network, contract_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE
       SET metadata_uri = EXCLUDED.metadata_uri, creator = EXCLUDED.creator,
           last_event_id = EXCLUDED.last_event_id, network = EXCLUDED.network,
           contract_id = EXCLUDED.contract_id`,
    [event.templateId, event.metadataUri, event.creator, ctx.at, ctx.eventId, ctx.network, ctx.contractId]
  );
  await snapshotTemplate(ctx, event.templateId);
  return 'applied';
};

const applyTemplateSelected: Handler<'tmpl_set'> = async (ctx, event) => {
  const folder = await setFolderTemplate(ctx, event.owner, event.templateId);
  // set_user_template also re-points an already-minted portfolio.
  const portfolio = await ctx.db.query(
    'UPDATE portfolios SET template_id = $2, updated_at = $3, last_event_id = $4 WHERE owner = $1',
    [event.owner, event.templateId, ctx.at, ctx.eventId]
  );
  // Orphaned only when the owner has no row at all to update.
  const outcome = outcomeOf(folder, portfolio);
  if (outcome === 'applied') {
    await snapshotFolder(ctx, event.owner);
    await snapshotPortfolio(ctx, event.owner);
  }
  return outcome;
};

const applyPortfolioMinted: Handler<'port_mint'> = async (ctx, event) => {
  const { cid, raw, valid } = normaliseCid(event.ipfsCid);
  await ctx.db.query(
    `INSERT INTO portfolios
       (owner, template_id, ipfs_cid, ipfs_cid_raw, cid_valid, cid_normalized, minted_at, updated_at,
        last_event_id, network, contract_id)
     VALUES ($1, $2, $3, $4, $5, $3, $6, $6, $7, $8, $9)
     ON CONFLICT (owner) DO UPDATE
       SET template_id = EXCLUDED.template_id, ipfs_cid = EXCLUDED.ipfs_cid,
           ipfs_cid_raw = EXCLUDED.ipfs_cid_raw, cid_valid = EXCLUDED.cid_valid,
           cid_normalized = EXCLUDED.cid_normalized, updated_at = EXCLUDED.updated_at,
           last_event_id = EXCLUDED.last_event_id, network = EXCLUDED.network,
           contract_id = EXCLUDED.contract_id`,
    [event.owner, event.templateId, cid, raw, valid, ctx.at, ctx.eventId, ctx.network, ctx.contractId]
  );
  // mint_portfolio also sets the owner's selected template. No folder yet is
  // fine: the portfolio row itself carries the template.
  await setFolderTemplate(ctx, event.owner, event.templateId);
  await snapshotFolder(ctx, event.owner);
  await snapshotPortfolio(ctx, event.owner);
  return 'applied';
};

const applyPortfolioUpdated: Handler<'port_upd'> = async (ctx, event) => {
  const { cid, raw, valid } = normaliseCid(event.ipfsCid);
  const outcome = outcomeOf(
    await ctx.db.query(
      `UPDATE portfolios
          SET ipfs_cid = $2, ipfs_cid_raw = $3, cid_valid = $4, cid_normalized = $2,
              updated_at = $5, last_event_id = $6
        WHERE owner = $1`,
      [event.owner, cid, raw, valid, ctx.at, ctx.eventId]
    )
  );
  if (outcome === 'applied') await snapshotPortfolio(ctx, event.owner);
  return outcome;
};

const applyPortfolioTransferred: Handler<'port_xfer'> = async (ctx, event) => {
  // Ownership moves in place: the mint date and content stay with the portfolio.
  const outcome = outcomeOf(
    await ctx.db.query(
      'UPDATE portfolios SET owner = $2, updated_at = $3, last_event_id = $4 WHERE owner = $1',
      [event.from, event.to, ctx.at, ctx.eventId]
    )
  );
  if (outcome === 'orphaned') return outcome;
  await ctx.db.query(
    `INSERT INTO ownership_history (event_id, portfolio_id, from_owner, to_owner, ledger, transferred_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (event_id) DO NOTHING`,
    [ctx.eventId, event.portfolioId, event.from, event.to, ctx.ledger, ctx.at]
  );
  await closePortfolioVersion(ctx, event.from);
  await snapshotPortfolio(ctx, event.to);
  return outcome;
};

export const handlers = {
  init: applyInit,
  adm_add: applyAdminAdded,
  adm_rm: applyAdminRemoved,
  folder_cl: applyFolderClaimed,
  tmpl_reg: applyTemplateRegistered,
  tmpl_set: applyTemplateSelected,
  port_mint: applyPortfolioMinted,
  port_upd: applyPortfolioUpdated,
  port_xfer: applyPortfolioTransferred,
} satisfies HandlerRegistry;

/**
 * Apply one decoded contract event to the read model. Runs inside the page
 * transaction (see processPage). Each event id is applied at most once, so
 * handlers don't need to be idempotent on their own, but they are written to
 * converge anyway, so a manual cursor rewind (docs/operations.md) is safe.
 */
export function applyEvent<T extends KnownTopic>(
  ctx: ApplyContext,
  event: EventFor<T>
): Promise<ApplyOutcome> {
  const registry: HandlerRegistry = handlers;
  const handler: Handler<T> = registry[event.topic as T];
  return handler(ctx, event);
}

/**
 * Recompute the precomputed `portfolio_cards` row for `owner` from the read
 * model. Every display field is projected here so card and listing reads are a
 * single-row index lookup. The `version` column is bumped on every change so
 * ETags change whenever any projected field does; a rebuild from scratch
 * produces identical rows because the projection is a pure function of the
 * read model (the version is derived from the portfolio/folder version rows).
 */
export async function refreshPortfolioCard(db: Queryable, owner: string): Promise<void> {
  await db.query(
    `INSERT INTO portfolio_cards
       (owner, folder_name, template_id, template_metadata_uri, template_creator,
        ipfs_cid, ipfs_cid_raw, cid_valid, minted_at, updated_at, version)
     SELECT
       p.owner,
       f.name,
       p.template_id,
       t.metadata_uri,
       t.creator,
       p.ipfs_cid,
       p.ipfs_cid_raw,
       p.cid_valid,
       p.minted_at,
       GREATEST(p.updated_at, COALESCE(f.updated_at, p.updated_at)),
       COALESCE(
         (SELECT MAX(v.version) FROM portfolio_versions v WHERE v.owner = p.owner),
         0
       )
     FROM portfolios p
     LEFT JOIN folders f ON f.owner = p.owner
     LEFT JOIN templates t ON t.id = p.template_id
     WHERE p.owner = $1
     ON CONFLICT (owner) DO UPDATE SET
       folder_name = EXCLUDED.folder_name,
       template_id = EXCLUDED.template_id,
       template_metadata_uri = EXCLUDED.template_metadata_uri,
       template_creator = EXCLUDED.template_creator,
       ipfs_cid = EXCLUDED.ipfs_cid,
       ipfs_cid_raw = EXCLUDED.ipfs_cid_raw,
       cid_valid = EXCLUDED.cid_valid,
       minted_at = EXCLUDED.minted_at,
       updated_at = EXCLUDED.updated_at,
       version = EXCLUDED.version`,
    [owner]
  );
}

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
      await recordAdminChange(db, eventId, ledger, 'init', null, event.admin, at);
      return;

    case 'adm_add':
      await db.query(
        'INSERT INTO admins (address, added_at, last_event_id) VALUES ($1, $2, $3) ON CONFLICT (address) DO UPDATE SET added_at = EXCLUDED.added_at, removed_at = NULL, last_event_id = EXCLUDED.last_event_id',
        [event.newAdmin, at, metadata.eventId]
      );
      await recordAdminChange(db, eventId, ledger, 'add', event.admin, event.newAdmin, at);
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
      await openRange(db, 'folder_versions', 'owner', event.owner, metadata.ledger, ['name'], [
        event.folderName,
      ]);
      await refreshPortfolioCard(db, event.owner);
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
      // Template metadata is projected onto every card that references it.
      await db.query(
        `SELECT owner FROM portfolio_cards WHERE template_id = $1
         UNION
         SELECT owner FROM portfolios WHERE template_id = $1`,
        [event.templateId]
      ).then(async (res) => {
        for (const row of res.rows as { owner: string }[]) {
          await refreshPortfolioCard(db, row.owner);
        }
      });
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
      await refreshPortfolioCard(db, event.owner);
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
      await refreshPortfolioCard(db, event.owner);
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
      await refreshPortfolioCard(db, event.owner);
      return;
    }

    case 'port_transfer':
      return;

    default: {
      // Exhaustiveness check: if a new topic is added to DecodedEvent without a
      // handler above, `event` is no longer `never` here and this fails to compile.
      const unhandled: never = event;
      throw new Error(`unhandled event topic: ${JSON.stringify(unhandled)}`);
    }
  }
}
