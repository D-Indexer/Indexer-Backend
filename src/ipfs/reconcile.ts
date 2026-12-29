import { getEnv } from '../config/env';
import { logger } from '../utils/logger';

type Db = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };

export type ReconcileResult = { pinned: number; unavailable: number; checked: number };

export type ReplicaProvider = {
  name: string;
  kind: 'kubo' | 'pinning-service';
  apiUrl: string;
  apiKey?: string;
};

export type ReplicaReconcileResult = {
  checked: number;
  underReplicated: string[];
  enqueued: number;
};

export type RetrievabilityResult = {
  cid: string;
  retrievable: boolean;
  gatewayReachable: boolean;
  providerFound: boolean;
  latencyMs: number;
  gatewayUrl?: string;
  error?: string;
};

export type RetrievabilityOptions = {
  gateways?: string[];
  routingUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

function parseReplicaProviders(raw: string | undefined): ReplicaProvider[] {
  if (!raw) return [];
  const providers: ReplicaProvider[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [name, kind, apiUrl, apiKey] = trimmed.split('|');
    if (!name || !apiUrl) continue;
    providers.push({
      name,
      kind: kind === 'pinning-service' ? 'pinning-service' : 'kubo',
      apiUrl,
      apiKey: apiKey || undefined,
    });
  }
  return providers;
}

export function getReplicaProviders(): ReplicaProvider[] {
  const env = getEnv() as Record<string, unknown>;
  return parseReplicaProviders(
    typeof env.IPFS_REPLICA_PROVIDERS === 'string' ? env.IPFS_REPLICA_PROVIDERS : undefined
  );
}

export function getReplicationPolicy(): { replicas: number; quorum: number } {
  const env = getEnv() as Record<string, unknown>;
  const replicas = Number(env.IPFS_REPLICATION ?? 1);
  const quorum = Number(env.IPFS_REPLICATION_QUORUM ?? 1);
  return {
    replicas: Number.isFinite(replicas) && replicas > 0 ? replicas : 1,
    quorum: Number.isFinite(quorum) && quorum > 0 ? quorum : 1,
  };
}

export async function reconcilePinReplicas(
  db: Db,
  enqueueReplication?: (cid: string, provider: string) => Promise<void>
): Promise<ReplicaReconcileResult> {
  const result: ReplicaReconcileResult = { checked: 0, underReplicated: [], enqueued: 0 };
  const providers = getReplicaProviders();
  const policy = getReplicationPolicy();
  if (providers.length === 0) return result;

  const cids = new Set<string>();
  const portfolioResult = await db.query('SELECT ipfs_cid FROM portfolios');
  for (const row of (portfolioResult as { rows: Array<{ ipfs_cid: string }> }).rows) cids.add(row.ipfs_cid);
  const templateResult = await db.query('SELECT metadata_uri FROM templates');
  for (const row of (templateResult as { rows: Array<{ metadata_uri: string }> }).rows) {
    if (row.metadata_uri.startsWith('ipfs://')) cids.add(row.metadata_uri.slice('ipfs://'.length));
  }

  for (const cid of cids) {
    result.checked++;
    const replicaResult = await db.query(
      `SELECT provider, status FROM pin_replicas WHERE cid = $1`,
      [cid]
    );
    const rows = (replicaResult as { rows: Array<{ provider: string; status: string }> }).rows;
    const pinnedProviders = new Set(
      rows.filter((r) => r.status === 'pinned').map((r) => r.provider)
    );
    const missing = providers.filter((p) => !pinnedProviders.has(p.name));
    const totalPinned = pinnedProviders.size + 1; // primary counts as one
    if (totalPinned < policy.replicas || missing.length > 0) {
      if (totalPinned < policy.replicas) result.underReplicated.push(cid);
      for (const provider of missing) {
        if (enqueueReplication) {
          await enqueueReplication(cid, provider.name);
          result.enqueued++;
        }
      }
    }
  }
  return result;
}

export async function checkRetrievability(
  cid: string,
  options: RetrievabilityOptions = {}
): Promise<RetrievabilityResult> {
  const env = getEnv() as Record<string, unknown>;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    options.timeoutMs ??
    (typeof env.IPFS_RETRIEVABILITY_TIMEOUT_MS === 'number'
      ? env.IPFS_RETRIEVABILITY_TIMEOUT_MS
      : 5000);
  const gateways =
    options.gateways ??
    (typeof env.IPFS_PUBLIC_GATEWAYS === 'string'
      ? env.IPFS_PUBLIC_GATEWAYS.split(',').map((g) => g.trim()).filter(Boolean)
      : ['https://ipfs.io', 'https://dweb.link']);
  const routingUrl =
    options.routingUrl ??
    (typeof env.IPFS_ROUTING_URL === 'string' ? env.IPFS_ROUTING_URL : undefined);

  const started = Date.now();
  let gatewayReachable = false;
  let gatewayUrl: string | undefined;
  let error: string | undefined;

  for (const gateway of gateways) {
    try {
      const url = new URL(`/ipfs/${cid}`, gateway);
      const response = await fetchImpl(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        gatewayReachable = true;
        gatewayUrl = gateway;
        break;
      }
      error = `gateway ${gateway} returned ${response.status}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  let providerFound = false;
  if (routingUrl) {
    try {
      const url = new URL(`/routing/v1/providers/${cid}`, routingUrl);
      const response = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        const body = (await response.json()) as { Providers?: unknown[] };
        providerFound = Array.isArray(body.Providers) && body.Providers.length > 0;
      }
    } catch (err) {
      if (!error) error = err instanceof Error ? err.message : String(err);
    }
  }

  const latencyMs = Date.now() - started;
  const retrievable = gatewayReachable || providerFound;
  if (!retrievable) {
    logger.warn('IPFS CID not retrievable', { cid, gatewayReachable, providerFound, error });
  }
  return { cid, retrievable, gatewayReachable, providerFound, latencyMs, gatewayUrl, error };
}

export async function reconcileCid(
  db: Db,
  cid: string,
  fetchImpl: typeof fetch = fetch
): Promise<'pinned' | 'unavailable'> {
  const env = getEnv();
  try {
    const lsUrl = new URL('/api/v0/pin/ls', env.IPFS_API_URL);
    lsUrl.searchParams.set('arg', cid);
    const lsResponse = await fetchImpl(lsUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(env.IPFS_TIMEOUT_MS),
    });

    if (!lsResponse.ok) {
      throw new Error(`pin ls failed with status ${lsResponse.status}`);
    }
    const ls = (await lsResponse.json()) as { Keys?: Record<string, unknown> };
    if (ls.Keys && Object.prototype.hasOwnProperty.call(ls.Keys, cid)) {
      await db.query(
        `INSERT INTO ipfs_cid_status (cid, status, last_checked_at, last_error, attempts, next_check_at)
         VALUES ($1, 'pinned', NOW(), NULL, 0, NULL)
         ON CONFLICT (cid) DO UPDATE SET status = 'pinned', last_checked_at = NOW(),
           last_error = NULL, attempts = 0, next_check_at = NULL`,
        [cid]
      );
      return 'pinned';
    }

    const addUrl = new URL('/api/v0/pin/add', env.IPFS_API_URL);
    addUrl.searchParams.set('arg', cid);
    const addResponse = await fetchImpl(addUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(env.IPFS_TIMEOUT_MS),
    });
    if (!addResponse.ok) {
      throw new Error(`pin add failed with status ${addResponse.status}`);
    }
    await db.query(
      `INSERT INTO ipfs_cid_status (cid, status, last_checked_at, last_error, attempts, next_check_at)
       VALUES ($1, 'pinned', NOW(), NULL, 0, NULL)
       ON CONFLICT (cid) DO UPDATE SET status = 'pinned', last_checked_at = NOW(),
         last_error = NULL, attempts = 0, next_check_at = NULL`,
      [cid]
    );
    return 'pinned';
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'TimeoutError'
          ? 'IPFS node timed out'
          : err.message
        : String(err);
    await db.query(
      `INSERT INTO ipfs_cid_status (cid, status, last_checked_at, last_error, attempts, next_check_at)
       VALUES ($1, 'unavailable', NOW(), $2, 1,
               NOW() + INTERVAL '5 minutes')
       ON CONFLICT (cid) DO UPDATE SET status = 'unavailable', last_checked_at = NOW(),
         last_error = $2, attempts = ipfs_cid_status.attempts + 1,
         next_check_at = NOW() + (LEAST(60, 5 * POWER(2, ipfs_cid_status.attempts)) * INTERVAL '1 minute')`,
      [cid, message]
    );
    logger.warn('IPFS CID unavailable', { cid, error: message });
    return 'unavailable';
  }
}

export async function reconcileAll(db: Db, fetchImpl: typeof fetch = fetch): Promise<ReconcileResult> {
  const result: ReconcileResult = { pinned: 0, unavailable: 0, checked: 0 };
  const cids = new Set<string>();
  const portfolioResult = await db.query('SELECT ipfs_cid FROM portfolios WHERE ipfs_cid IS NOT NULL');
  for (const row of portfolioResult.rows as Array<{ ipfs_cid: string }>) cids.add(row.ipfs_cid);
  const templateResult = await db.query('SELECT metadata_uri FROM templates');
  for (const row of templateResult.rows as Array<{ metadata_uri: string }>) {
    if (row.metadata_uri.startsWith('ipfs://')) cids.add(row.metadata_uri.slice('ipfs://'.length));
  }

  for (const cid of cids) {
    result.checked++;
    const status = await reconcileCid(db, cid, fetchImpl);
    if (status === 'pinned') result.pinned++;
    else result.unavailable++;
  }
  return result;
}
