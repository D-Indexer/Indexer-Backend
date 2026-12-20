import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

/**
 * SSRF-safe outbound HTTP client.
 *
 * Every outbound request the service makes (webhooks, template metadata,
 * RPC, Kubo) must go through `safeFetch`. It resolves DNS itself, refuses
 * private / loopback / link-local / CGNAT / multicast / IPv6 ULA targets,
 * pins the connection to the vetted IP (no DNS rebinding), forbids redirects
 * to disallowed hosts, and enforces timeouts and response size caps.
 *
 * Internal destinations (RPC, Kubo) are allow-listed explicitly via config.
 */

export interface SafeFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer | Uint8Array;
  /** Request timeout in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Maximum response body size in bytes. Default 1 MiB. */
  maxResponseBytes?: number;
  /** Maximum number of redirects to follow. Default 3. */
  maxRedirects?: number;
  /** Injectable DNS resolver (for tests). Defaults to dns.promises.lookup. */
  resolveHost?: (hostname: string) => Promise<{ address: string; family: number }>;
  /** Hosts explicitly allowed to resolve to private addresses (RPC, Kubo). */
  allowHosts?: string[];
}

export interface SafeFetchResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  url: string;
}

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;

function parseIPv4(address: string): [number, number, number, number] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIPv6(address: string): number[] | null {
  let addr = address;
  const zoneIndex = addr.indexOf('%');
  if (zoneIndex !== -1) addr = addr.slice(0, zoneIndex);

  let ipv4Tail: number[] | null = null;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1) {
    const tail = addr.slice(lastColon + 1);
    if (tail.includes('.')) {
      const v4 = parseIPv4(tail);
      if (!v4) return null;
      ipv4Tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
      addr = addr.slice(0, lastColon + 1) + '0';
    }
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const groups: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };

  let groups: number[];
  if (halves.length === 2) {
    const head = parseGroups(halves[0]);
    const tail = parseGroups(halves[1]);
    if (!head || !tail) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return null;
    groups = [...head, ...new Array(missing).fill(0), ...tail];
  } else {
    const all = parseGroups(halves[0]);
    if (!all) return null;
    groups = all;
  }

  if (groups.length !== 8) return null;
  if (ipv4Tail) {
    groups[6] = ipv4Tail[0];
    groups[7] = ipv4Tail[1];
  }
  return groups;
}

/**
 * Determine whether an IP address is in a private, loopback, link-local,
 * CGNAT, multicast, reserved or IPv6 ULA range that must be refused.
 */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const v4 = parseIPv4(address);
    if (!v4) return true; // Fail closed on unparseable input.
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 192 && b === 0 && v4[2] === 0) return true; // IETF protocol
    if (a === 192 && b === 0 && v4[2] === 2) return true; // TEST-NET-1
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51 && v4[2] === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && v4[2] === 113) return true; // TEST-NET-3
    if (a >= 224 && a <= 239) return true; // multicast
    if (a >= 240) return true; // reserved + broadcast
    return false;
  }

  if (family === 6) {
    const groups = parseIPv6(address);
    if (!groups) return true; // Fail closed.
    if (groups.every((g, i) => (i === 7 ? g === 1 : g === 0))) return true; // ::1
    if (groups.every((g) => g === 0)) return true; // ::
    // IPv4-mapped ::ffff:0:0/96
    if (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0xffff
    ) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return isPrivateAddress(v4);
    }
    // IPv4-compatible ::/96 (deprecated)
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
      if (groups[6] !== 0 || groups[7] !== 0) {
        const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
        return isPrivateAddress(v4);
      }
    }
    if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((groups[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((groups[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }

  return true; // Not a valid IP literal — fail closed.
}

interface ResolvedTarget {
  address: string;
  family: number;
}

function isAllowListed(url: URL, allowHosts: string[]): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return allowHosts.some((allowed) => {
    const a = allowed.toLowerCase();
    return a === host || a === url.host.toLowerCase();
  });
}

/**
 * Resolve a URL's hostname exactly once and validate the resolved address.
 * Throws `SsrfError` if the URL is unsafe.
 */
export async function resolveSafeTarget(
  url: URL,
  resolveHost: (hostname: string) => Promise<{ address: string; family: number }>,
  allowHosts: string[] = [],
): Promise<ResolvedTarget> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfError(`Unsupported protocol: ${url.protocol}`);
  }
  const hostname = url.hostname;
  if (!hostname) throw new SsrfError('URL has no hostname');

  const bare = hostname.replace(/^\[|\]$/g, '');
  const literalFamily = isIP(bare);
  const resolved: ResolvedTarget =
    literalFamily !== 0
      ? { address: bare, family: literalFamily }
      : await resolveHost(hostname);

  if (isPrivateAddress(resolved.address) && !isAllowListed(url, allowHosts)) {
    throw new SsrfError(`Refusing to connect to private address: ${resolved.address}`);
  }
  return resolved;
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function sendOnce(
  url: URL,
  target: ResolvedTarget,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: Buffer;
    timeoutMs: number;
    maxResponseBytes: number;
  },
): Promise<RawResponse> {
  const isHttps = url.protocol === 'https:';
  const requestFn = isHttps ? httpsRequest : httpRequest;
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const hostHeader = url.port ? `${url.hostname}:${url.port}` : url.hostname;

  return new Promise<RawResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = requestFn(
      {
        protocol: url.protocol,
        host: target.address,
        family: target.family,
        port,
        method: options.method,
        path: `${url.pathname}${url.search}`,
        headers: {
          ...options.headers,
          Host: hostHeader,
          ...(options.body ? { 'Content-Length': String(options.body.byteLength) } : {}),
        },
        ...(isHttps ? { servername: url.hostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxResponseBytes) {
            req.destroy(new SsrfError(`Response exceeded ${options.maxResponseBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
            }),
          ),
        );
        res.on('error', (err) => finish(() => reject(err)));
      },
    );

    req.setTimeout(options.timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${options.timeoutMs}ms`));
    });
    req.on('error', (err) => finish(() => reject(err)));

    if (options.body) req.write(options.body);
    req.end();
  });
}

/**
 * Perform an SSRF-safe HTTP(S) request.
 */
export async function safeFetch(
  input: string | URL,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const allowHosts = options.allowHosts ?? [];
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) => {
      const result = await lookup(hostname);
      return { address: result.address, family: result.family };
    });

  const method = (options.method ?? 'GET').toUpperCase();
  const body =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : typeof options.body === 'string'
          ? Buffer.from(options.body)
          : Buffer.from(options.body);

  let url = input instanceof URL ? new URL(input.toString()) : new URL(input);

  for (let redirects = 0; ; redirects++) {
    const target = await resolveSafeTarget(url, resolveHost, allowHosts);
    const res = await sendOnce(url, target, {
      method,
      headers: options.headers ?? {},
      body,
      timeoutMs,
      maxResponseBytes,
    });

    const location = res.headers.location;
    const isRedirect = res.status >= 300 && res.status < 400 && typeof location === 'string';
    if (!isRedirect) {
      return {
        status: res.status,
        ok: res.status >= 200 && res.status < 300,
        headers: res.headers,
        body: res.body,
        url: url.toString(),
      };
    }
    if (redirects >= maxRedirects) {
      throw new SsrfError(`Too many redirects (max ${maxRedirects})`);
    }
    // Redirect targets are re-validated on the next loop iteration, so a
    // redirect to a private address is refused.
    url = new URL(location, url);
  }
}
