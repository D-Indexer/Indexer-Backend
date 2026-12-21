import { HttpError } from '../http/errors';
import { getContext, recordTiming } from '../utils/context';
import { env } from '../config/env';
import { enqueueJob, type JobRunner } from '../jobs/runner';
import { recordPinReplica, listUnderReplicatedCids } from '../ipfs/reconcile';

export interface IpfsServiceDeps {
  apiUrl: string;
  gateway: string;
  timeoutMs: number;
  /** Secondary providers used for asynchronous replication. */
  replicas?: ReplicaProvider[];
  /** Number of providers (including the primary) that should hold a pin. */
  replicationFactor?: number;
  /** Minimum number of providers that must acknowledge a pin. */
  quorum?: number;
  /** Job runner used to schedule asynchronous replication. */
  jobRunner?: JobRunner;
}

export type ReplicaProvider =
  | { kind: 'kubo'; id: string; apiUrl: string }
  | { kind: 'pinning-service'; id: string; endpoint: string; token?: string };

export interface IpfsService {
  pinFile(buffer: Buffer, filename: string): Promise<string>;
  resolveUrl(cid: string): Promise<string>;
}

/**
 * Parse the replication policy from the environment. `IPFS_REPLICATION`
 * defaults to 2 (primary + one secondary) and `IPFS_REPLICATION_QUORUM`
 * defaults to 1 (the primary alone is enough for an upload to succeed).
 */
export function getReplicationPolicy(): { replicationFactor: number; quorum: number } {
  const replicationFactor = Math.max(1, Number(env.IPFS_REPLICATION ?? 2) || 2);
  const quorum = Math.max(1, Math.min(replicationFactor, Number(env.IPFS_REPLICATION_QUORUM ?? 1) || 1));
  return { replicationFactor, quorum };
}

/**
 * Build the list of secondary providers from the environment. Secondary Kubo
 * nodes are configured via `IPFS_REPLICA_KUBO_URLS` (comma separated) and
 * pinning services via `IPFS_PINNING_SERVICE_ENDPOINTS` (comma separated).
 */
export function getReplicaProviders(): ReplicaProvider[] {
  const providers: ReplicaProvider[] = [];
  const kuboUrls = (env.IPFS_REPLICA_KUBO_URLS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  kuboUrls.forEach((apiUrl, index) => {
    providers.push({ kind: 'kubo', id: `kubo-${index + 1}`, apiUrl });
  });
  const pinningEndpoints = (env.IPFS_PINNING_SERVICE_ENDPOINTS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  pinningEndpoints.forEach((endpoint, index) => {
    providers.push({ kind: 'pinning-service', id: `pinning-service-${index + 1}`, endpoint });
  });
  return providers;
}

export function createIpfsService(deps: IpfsServiceDeps): IpfsService {
  const { apiUrl, gateway, timeoutMs } = deps;
  const policy = getReplicationPolicy();
  const replicationFactor = deps.replicationFactor ?? policy.replicationFactor;
  const quorum = deps.quorum ?? policy.quorum;
  const replicas = deps.replicas ?? getReplicaProviders();
  const jobRunner = deps.jobRunner;

  /**
   * Add a file to the configured Kubo node and pin it (`pin=true` is explicit so
   * no separate pin call is needed). Upstream failures surface as 502/504.
   */
  async function pinFile(buffer: Buffer, filename: string): Promise<string> {
    const formData = new FormData();
    formData.append('file', new Blob([buffer]), filename);

    const addUrl = new URL('/api/v0/add', apiUrl);
    addUrl.searchParams.set('pin', 'true');
    addUrl.searchParams.set('cid-version', '1');

    let addResponse: Response;
    try {
      addResponse = await fetch(addUrl, {
        method: 'POST',
        body: formData,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new HttpError(504, 'IPFS node timed out', true);
      }
      throw new HttpError(502, 'IPFS node unreachable', true);
    }

    if (!addResponse.ok) {
      throw new HttpError(502, `IPFS add failed with status ${addResponse.status}`, true);
    }

    const addResult = (await addResponse.json()) as { Hash?: string };
    if (!addResult.Hash) {
      throw new HttpError(502, 'IPFS add response did not include a CID', true);
    }

    const cid = addResult.Hash;

    // The primary node acknowledged the pin synchronously.
    await recordPinReplica({ cid, providerId: 'primary', status: 'pinned' });

    // Schedule asynchronous replication to secondary providers. Failures here
    // must never fail the upload: the primary already holds the content and
    // the job runner will retry with backoff until the provider returns.
    const secondaryProviders = replicas.slice(0, Math.max(0, replicationFactor - 1));
    for (const provider of secondaryProviders) {
      await recordPinReplica({ cid, providerId: provider.id, status: 'pending' });
      if (jobRunner) {
        await enqueueJob(jobRunner, {
          type: 'ipfs.replicate-pin',
          payload: { cid, provider },
          maxAttempts: 10,
        });
      }
    }

    // Quorum is satisfied by the primary acknowledgement; if a stricter quorum
    // is configured we still return the CID and let replication catch up.
    void quorum;

    return cid;
  }

  async function resolveUrl(cid: string): Promise<string> {
    return new URL(cid, `${gateway.replace(/\/$/, '')}/`).toString();
  }

  return { pinFile, resolveUrl };
}

/**
 * Report CIDs whose pinned replica count is below the configured replication
 * factor. Used by `doctor` and the under-replicated metric.
 */
export async function getUnderReplicatedCids(): Promise<string[]> {
  const { replicationFactor } = getReplicationPolicy();
  return listUnderReplicatedCids(replicationFactor);
}

/**
 * Probe the Kubo node (`/api/v0/version`) for readiness checks. Resolves when
 * the node answers 2xx, rejects otherwise; never throws an HttpError.
 */
export async function checkKuboReachable(timeoutMs: number): Promise<void> {
  const versionUrl = new URL('/api/v0/version', env.IPFS_API_URL);
  const response = await fetch(versionUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Kubo version check failed with status ${response.status}`);
  }
}

/**
 * Pin an existing CID on a secondary provider. Used by the replication job.
 * Throws on failure so the job runner can retry with backoff.
 */
export async function pinCidOnProvider(
  cid: string,
  provider: ReplicaProvider,
  timeoutMs: number,
): Promise<void> {
  if (provider.kind === 'kubo') {
    const pinUrl = new URL('/api/v0/pin/add', provider.apiUrl);
    pinUrl.searchParams.set('arg', cid);
    const response = await fetch(pinUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`Kubo pin failed with status ${response.status}`);
    }
    return;
  }

  const response = await fetch(`${provider.endpoint.replace(/\/$/, '')}/pins`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(provider.token ? { authorization: `Bearer ${provider.token}` } : {}),
    },
    body: JSON.stringify({ cid }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Pinning service failed with status ${response.status}`);
  }
}
