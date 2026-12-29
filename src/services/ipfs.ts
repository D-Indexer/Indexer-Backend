import type { Pool } from 'pg';
import { getEnv, type AppEnv } from '../config/env';
import { HttpError } from '../http/errors';
import { getContext, withTiming } from '../utils/context';
import { logger } from '../utils/logger';
import { cidV1RawSha256, normaliseCid, SINGLE_BLOCK_BYTES } from './cid';

export interface IpfsServiceDeps {
  apiUrl: string;
  gateway: string;
  timeoutMs: number;
  /** Bearer token for the Kubo RPC API. */
  apiAuth?: string;
  /** Check that Kubo returned the CID of the bytes that were sent. */
  verifyCid: boolean;
}

export interface BundleFile {
  /** Path within the directory, e.g. `manifest.json` or `assets/avatar.png`. */
  path: string;
  buffer: Buffer;
}

export interface BundleResult {
  /** CID of the directory that wraps the files. */
  rootCid: string;
  /** CID of each file by path. */
  files: Record<string, string>;
}

export interface IpfsService {
  pinFile(buffer: Buffer, filename: string): Promise<string>;
  /** Add files as one directory and pin its root. */
  pinBundle(files: BundleFile[]): Promise<BundleResult>;
  resolveUrl(cid: string): Promise<string>;
  /** Resolves when the Kubo node answers `/api/v0/version`, rejects otherwise. */
  checkReachable(timeoutMs: number): Promise<void>;
}

/** Kubo RPC failures surface as 502/504. */
function upstreamError(err: unknown): HttpError {
  return err instanceof Error && err.name === 'TimeoutError'
    ? new HttpError(504, 'IPFS node timed out', true)
    : new HttpError(502, 'IPFS node unreachable', true);
}

export function createIpfsService(deps: IpfsServiceDeps): IpfsService {
  const { apiUrl, gateway, timeoutMs, apiAuth, verifyCid } = deps;

  function headers(): Record<string, string> {
    const requestId = getContext()?.requestId;
    return {
      ...(apiAuth === undefined ? {} : { authorization: `Bearer ${apiAuth}` }),
      ...(requestId === undefined ? {} : { 'x-request-id': requestId }),
    };
  }

  async function add(files: BundleFile[], params: Record<string, string>): Promise<Response> {
    const formData = new FormData();
    // Kubo uses the multipart filename as the path within the directory.
    for (const file of files) formData.append('file', new Blob([file.buffer]), file.path);

    const url = new URL('/api/v0/add', apiUrl);
    // `pin=true` is explicit so no separate pin call is needed; the rest fixes the CID for given bytes.
    const query = {
      pin: 'true',
      'cid-version': '1',
      'raw-leaves': 'true',
      hash: 'sha2-256',
      chunker: `size-${SINGLE_BLOCK_BYTES}`,
      ...params,
    };
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        body: formData,
        headers: headers(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw upstreamError(err);
    }
    if (!response.ok) {
      throw new HttpError(502, `IPFS add failed with status ${response.status}`, true);
    }
    return response;
  }

  function assertExpectedCid(buffer: Buffer, returnedCid: string): void {
    // Larger files get a DAG root that can't be derived without building the DAG.
    if (!verifyCid || buffer.byteLength > SINGLE_BLOCK_BYTES) return;
    const expectedCid = cidV1RawSha256(buffer);
    if (returnedCid === expectedCid) return;
    logger.error('IPFS CID mismatch', { expectedCid, returnedCid });
    throw new HttpError(502, 'IPFS add returned a CID that does not match the uploaded bytes', true);
  }

  return {
    pinFile: (buffer, filename) =>
      withTiming('ipfs', async () => {
        const response = await add([{ path: filename, buffer }], {});
        const { Hash: cid } = (await response.json()) as { Hash?: string };
        if (!cid) throw new HttpError(502, 'IPFS add response did not include a CID', true);
        assertExpectedCid(buffer, cid);
        return cid;
      }),

    pinBundle: (files) =>
      withTiming('ipfs', async () => {
        const response = await add(files, { 'wrap-with-directory': 'true' });
        // NDJSON, one entry per file and directory; the wrapping directory has an empty name.
        let entries: Array<{ Name?: string; Hash?: string }>;
        try {
          entries = (await response.text())
            .split('\n')
            .filter((line) => line.trim() !== '')
            .map((line) => JSON.parse(line) as { Name?: string; Hash?: string });
        } catch {
          throw new HttpError(502, 'IPFS add response was not valid NDJSON', true);
        }
        const cids = new Map(entries.map((entry) => [entry.Name ?? '', entry.Hash]));
        const rootCid = cids.get('');
        if (!rootCid) throw new HttpError(502, 'IPFS add response did not include a root CID', true);

        const result: BundleResult = { rootCid, files: {} };
        for (const { path, buffer } of files) {
          const cid = cids.get(path);
          if (!cid) throw new HttpError(502, `IPFS add response did not include ${path}`, true);
          assertExpectedCid(buffer, cid);
          result.files[path] = cid;
        }
        return result;
      }),

    async resolveUrl(cid) {
      return new URL(cid, `${gateway.replace(/\/$/, '')}/`).toString();
    },

    async checkReachable(probeTimeoutMs) {
      const response = await fetch(new URL('/api/v0/version', apiUrl), {
        method: 'POST',
        headers: headers(),
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      if (!response.ok) throw new Error(`Kubo version check failed with status ${response.status}`);
    },
  };
}

export function ipfsServiceFromEnv(env: AppEnv): IpfsService {
  return createIpfsService({
    apiUrl: env.IPFS_API_URL,
    gateway: env.IPFS_GATEWAY,
    timeoutMs: env.IPFS_TIMEOUT_MS,
    verifyCid: env.IPFS_VERIFY_CID,
    ...(env.IPFS_API_AUTH === undefined ? {} : { apiAuth: env.IPFS_API_AUTH }),
  });
}

/** `pinFile` with the process environment, for callers outside the composition root. */
export const pinFile: IpfsService['pinFile'] = (buffer, filename) =>
  ipfsServiceFromEnv(getEnv()).pinFile(buffer, filename);

/** `resolveUrl` with the process environment, for callers outside the composition root. */
export const resolveUrl: IpfsService['resolveUrl'] = (cid) => ipfsServiceFromEnv(getEnv()).resolveUrl(cid);

/** Whether an indexed portfolio (current or past) or template references this content. */
export async function isCidReferenced(db: Pick<Pool, 'query'>, cid: string): Promise<boolean> {
  const canonical = normaliseCid(cid).cid;
  if (canonical === null) return false;
  const { rows } = await db.query<{ metadata_uri: string | null }>(
    `SELECT NULL AS metadata_uri FROM portfolio_versions WHERE ipfs_cid = $1
      UNION ALL
     SELECT metadata_uri FROM templates WHERE metadata_uri LIKE 'ipfs://%'`,
    [canonical]
  );
  return rows.some(({ metadata_uri: uri }) => {
    if (uri === null) return true;
    const root = uri.slice('ipfs://'.length).split('/')[0] ?? '';
    return normaliseCid(root).cid === canonical;
  });
}
