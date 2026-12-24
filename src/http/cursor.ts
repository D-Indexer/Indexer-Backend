import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEnv } from '../config/env';
import { badRequest } from './errors';

/** Cursor format version; bump when the payload or MAC layout changes. */
export const CURSOR_VERSION = 'v1';

/** Truncated HMAC-SHA256 length in bytes (128 bits -> 22 base64url chars). */
const MAC_BYTES = 16;

/** Fallback secret used only outside production when CURSOR_SECRET is unset. */
const DEV_FALLBACK_SECRET = 'd-indexer-dev-cursor-secret-do-not-use-in-prod';

export type CursorOrder = 'claimed_at' | 'minted_at' | 'updated_at';

export type CursorFilterValue = string | number | boolean | null | undefined;

export interface CursorScope {
  /** Logical listing resource name (e.g. `folders`, `portfolios`, `templates`). */
  resource: string;
  /** Sort field / direction for the listing. */
  sort: string;
  /** Active filter parameters bound to the cursor. */
  filters?: Record<string, CursorFilterValue>;
}

export interface ListCursor {
  order: CursorOrder;
  /** Timestamp of the last row on the previous page (ISO 8601). */
  at: string;
  /** Tie-breaker: the row's primary key (owner address). */
  owner: string;
}

export interface CursorSecrets {
  primary: string;
  previous?: string;
}

interface CursorPayloadV1 {
  o: CursorOrder;
  a: string;
  w: string;
  s: string;
}

const OWNER_PATTERN = /^[GC][A-Z2-7]{55}$/;

function resolveSecrets(override?: CursorSecrets): CursorSecrets {
  if (override) return override;
  try {
    const env = getEnv();
    return {
      primary: env.CURSOR_SECRET ?? DEV_FALLBACK_SECRET,
      previous: env.CURSOR_SECRET_PREVIOUS,
    };
  } catch {
    return {
      primary: process.env.CURSOR_SECRET || DEV_FALLBACK_SECRET,
      previous: process.env.CURSOR_SECRET_PREVIOUS || undefined,
    };
  }
}

/**
 * Canonicalize a listing scope into a deterministic string so cursors are
 * cryptographically bound to `(resource, sort, filters)`.
 */
export function canonicalizeScope(scope: CursorScope): string {
  const filters = scope.filters ?? {};
  const entries = Object.keys(filters)
    .filter((k) => filters[k] !== undefined)
    .sort()
    .map((k) => `${k}=${JSON.stringify(filters[k])}`);
  return `${scope.resource}|${scope.sort}|${entries.join('&')}`;
}

function sign(input: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(input).digest().subarray(0, MAC_BYTES);
}

function verifyMac(input: string, macB64: string, secrets: CursorSecrets): boolean {
  let provided: Buffer;
  try {
    provided = Buffer.from(macB64, 'base64url');
  } catch {
    return false;
  }
  if (provided.length !== MAC_BYTES) return false;
  // Reject non-canonical base64url encodings (e.g., extra padding or trailing bits).
  if (provided.toString('base64url') !== macB64) return false;

  const candidates = [secrets.primary, ...(secrets.previous ? [secrets.previous] : [])];
  for (const secret of candidates) {
    const expected = sign(input, secret);
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      return true;
    }
  }
  return false;
}

function invalidCursor(reason = 'Invalid pagination cursor'): never {
  throw badRequest(reason, undefined, 'invalid_cursor');
}

/**
 * Build a tamper-proof, versioned, scope-bound opaque cursor:
 * `v1.<base64url payload>.<HMAC-SHA256 truncated>`
 */
export function encodeCursor(
  cursor: ListCursor,
  scope?: CursorScope,
  secrets?: CursorSecrets,
): string {
  const effectiveScope: CursorScope = scope ?? { resource: 'folders', sort: cursor.order };
  const payload: CursorPayloadV1 = {
    o: cursor.order,
    a: cursor.at,
    w: cursor.owner,
    s: canonicalizeScope(effectiveScope),
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${CURSOR_VERSION}.${encodedPayload}`;
  const mac = sign(signingInput, resolveSecrets(secrets).primary).toString('base64url');
  return `${signingInput}.${mac}`;
}

/**
 * Decode and verify a cursor against its expected ordering and listing scope.
 * Any version mismatch, MAC failure, malformed payload, or scope mismatch
 * throws a 400 HttpError with `code: 'invalid_cursor'`.
 */
export function decodeCursor(
  raw: string,
  order: CursorOrder,
  scope?: CursorScope,
  secrets?: CursorSecrets,
): ListCursor {
  if (typeof raw !== 'string' || raw.length === 0) invalidCursor();

  const parts = raw.split('.');
  if (parts.length !== 3) invalidCursor();

  const [version, encodedPayload, macB64] = parts;
  if (version !== CURSOR_VERSION) invalidCursor();
  if (!encodedPayload || !macB64) invalidCursor();

  const signingInput = `${version}.${encodedPayload}`;
  if (!verifyMac(signingInput, macB64, resolveSecrets(secrets))) {
    invalidCursor();
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    parsed = JSON.parse(json);
  } catch {
    invalidCursor();
  }

  if (typeof parsed !== 'object' || parsed === null) invalidCursor();
  const payload = parsed as Partial<CursorPayloadV1>;

  if (payload.o !== order) invalidCursor();
  if (typeof payload.w !== 'string' || !OWNER_PATTERN.test(payload.w)) invalidCursor();
  if (typeof payload.a !== 'string') invalidCursor();

  const timestamp = new Date(payload.a);
  if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== payload.a) {
    invalidCursor();
  }

  const effectiveScope: CursorScope = scope ?? { resource: 'folders', sort: order };
  const expectedScope = canonicalizeScope(effectiveScope);
  if (payload.s !== expectedScope) invalidCursor();

  return { order: payload.o, at: payload.a, owner: payload.w };
}
