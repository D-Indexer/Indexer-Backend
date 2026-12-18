import type { PoolClient } from 'pg';
import { CID } from 'multiformats/cid';
import { base32 } from 'multiformats/bases/base32';
import type { DecodedEvent } from './decode';
import { normaliseCid } from '../services/cid';
import type { ProjectionRegistry } from './projections/registry';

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
 * Outcome of applying one event. `orphaned` means the event updates a row that
 * does not exist yet (the indexer started partway through history, or the
 * parent event is later in the same page); it is stored and re-applied when the
 * parent row arrives.
 */
export type ApplyOutcome = 'applied' | 'orphaned';

/**
 * Registry of downstream projections. Populated at the composition root (see
 * src/container.ts) so the core page path never needs to know which derived
 * structures exist.
 */
let registry: ProjectionRegistry | null = null;

/**
 * Install the projection registry used by applyEvent/reapplyOrphans. Called
 * once at the composition root before the indexer starts.
 */
export function setProjectionRegistry(next: ProjectionRegistry): void {
  registry = next;
}

function requireRegistry(): ProjectionRegistry {
  if (!registry) {
    throw new Error('projection registry not configured; call setProjectionRegistry() first');
  }
  return registry;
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
  }
}

/**
 * Apply one decoded contract event to the read model. Runs inside the page
 * transaction (see processPage); `at` is the ledger close time of the event.
 * Each event id is applied at most once, so handlers don't need to be
 * idempotent on their own, but they are written as upserts anyway so a manual
 * cursor rewind (docs/operations.md) converges to the same state.
 *
 * All derived structures are owned by registered projections; this function
 * only delegates to them in deterministic order.
 */
export async function applyEvent(db: Queryable, event: DecodedEvent, at: Date): Promise<ApplyOutcome> {
  const ctx = { db, event, at };
  await requireRegistry().applyAll(ctx, event);
  return 'applied';
}

/**
 * Re-apply events that were previously stored as orphaned (their parent row
 * had not arrived yet). Delegates to the registered projections in the same
 * deterministic order as applyEvent.
 */
export async function reapplyOrphans(
  db: Queryable,
  events: DecodedEvent[],
  at: Date
): Promise<void> {
  const reg = requireRegistry();
  for (const event of events) {
    await reg.applyAll({ db, event, at }, event);
  }
}
