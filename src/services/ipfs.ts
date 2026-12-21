import { HttpError } from '../http/errors';
import { getContext, recordTiming } from '../utils/context';

export interface IpfsServiceDeps {
  apiUrl: string;
  gateway: string;
  timeoutMs: number;
}

export interface IpfsService {
  pinFile(buffer: Buffer, filename: string): Promise<string>;
  resolveUrl(cid: string): Promise<string>;
  /**
   * Fetch the full content for a CID from Kubo (`/api/v0/cat`).
   */
  catFile(cid: string): Promise<Buffer>;
  /**
   * Fetch a byte range for a CID from Kubo using `offset`/`length` on `/api/v0/cat`.
   */
  catRange(cid: string, offset: number, length: number): Promise<Buffer>;
  /**
   * Determine the total content length for a CID (via Kubo `stat`/`size`).
   */
  getContentLength(cid: string): Promise<number>;
}

export function createIpfsService(deps: IpfsServiceDeps): IpfsService {
  const { apiUrl, gateway, timeoutMs } = deps;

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

    return addResult.Hash;
  }

  async function resolveUrl(cid: string): Promise<string> {
    return new URL(cid, `${gateway.replace(/\/$/, '')}/`).toString();
  }

  async function catRequest(cid: string, params?: Record<string, string>): Promise<Buffer> {
    const catUrl = new URL('/api/v0/cat', apiUrl);
    catUrl.searchParams.set('arg', cid);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        catUrl.searchParams.set(key, value);
      }
    }

    let response: Response;
    try {
      response = await fetch(catUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new HttpError(504, 'IPFS node timed out', true);
      }
      throw new HttpError(502, 'IPFS node unreachable', true);
    }

    if (!response.ok) {
      throw new HttpError(502, `IPFS cat failed with status ${response.status}`, true);
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  async function catFile(cid: string): Promise<Buffer> {
    return catRequest(cid);
  }

  async function catRange(cid: string, offset: number, length: number): Promise<Buffer> {
    return catRequest(cid, { offset: String(offset), length: String(length) });
  }

  async function getContentLength(cid: string): Promise<number> {
    const statUrl = new URL('/api/v0/files/stat', apiUrl);
    statUrl.searchParams.set('arg', `/ipfs/${cid}`);

    let response: Response;
    try {
      response = await fetch(statUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new HttpError(504, 'IPFS node timed out', true);
      }
      throw new HttpError(502, 'IPFS node unreachable', true);
    }

    if (!response.ok) {
      throw new HttpError(502, `IPFS stat failed with status ${response.status}`, true);
    }

    const statResult = (await response.json()) as { Size?: number };
    if (typeof statResult.Size !== 'number') {
      throw new HttpError(502, 'IPFS stat response did not include a size', true);
    }

    return statResult.Size;
  }

  return { pinFile, resolveUrl, catFile, catRange, getContentLength };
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
