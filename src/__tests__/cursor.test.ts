import {
  CURSOR_VERSION,
  CursorOrder,
  CursorScope,
  CursorSecrets,
  decodeCursor,
  encodeCursor,
  ListCursor,
} from '../http/cursor';
import { HttpError } from '../http/errors';

const SECRETS: CursorSecrets = {
  primary: 'primary-secret-key-for-testing-32bytes',
  previous: 'previous-secret-key-for-testing-32bytes',
};

const ORDERS: CursorOrder[] = ['claimed_at', 'minted_at', 'updated_at'];
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function makeOwner(seed: number): string {
  const prefix = seed % 2 === 0 ? 'G' : 'C';
  let out = prefix;
  let state = seed + 1;
  for (let i = 0; i < 55; i += 1) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    out += BASE32[state % BASE32.length];
  }
  return out;
}

function expectInvalidCursor(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpError);
  const httpErr = caught as HttpError;
  expect(httpErr.statusCode).toBe(400);
  expect(httpErr.code).toBe('invalid_cursor');
}

describe('tamper-proof, versioned pagination cursors (#364)', () => {
  it('encodes cursors as v1.<base64url payload>.<HMAC-SHA256 truncated>', () => {
    const cursor: ListCursor = {
      order: 'claimed_at',
      at: '2026-01-15T12:34:56.789Z',
      owner: makeOwner(1),
    };
    const scope: CursorScope = { resource: 'folders', sort: 'claimed_at' };
    const token = encodeCursor(cursor, scope, SECRETS);

    const parts = token.split('.');
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe(CURSOR_VERSION);
    expect(parts[1].length).toBeGreaterThan(0);
    expect(parts[2]).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('property-based round-trip across 50 randomized cursors and filter scopes', () => {
    for (let i = 0; i < 50; i += 1) {
      const order = ORDERS[i % ORDERS.length];
      const cursor: ListCursor = {
        order,
        at: new Date(1_700_000_000_000 + i * 97_331).toISOString(),
        owner: makeOwner(i + 10),
      };
      const scope: CursorScope = {
        resource: i % 2 === 0 ? 'folders' : 'portfolios',
        sort: `${order}:asc`,
        filters: {
          templateId: i % 5,
          active: i % 3 === 0,
          tag: `tag-${i}`,
        },
      };

      const token = encodeCursor(cursor, scope, SECRETS);
      // Filter key order should not affect canonical scope matching
      const reorderedScope: CursorScope = {
        resource: scope.resource,
        sort: scope.sort,
        filters: {
          tag: `tag-${i}`,
          active: i % 3 === 0,
          templateId: i % 5,
        },
      };

      const decoded = decodeCursor(token, order, reorderedScope, SECRETS);
      expect(decoded).toEqual(cursor);
    }
  });

  it('rejects any single-character tamper in payload or MAC with 400 invalid_cursor', () => {
    const cursor: ListCursor = {
      order: 'claimed_at',
      at: '2026-02-01T00:00:00.000Z',
      owner: makeOwner(42),
    };
    const scope: CursorScope = { resource: 'folders', sort: 'claimed_at' };
    const token = encodeCursor(cursor, scope, SECRETS);
    const [version, payload, mac] = token.split('.');

    // Flip a character in the payload
    const flippedPayload = (payload[0] === 'A' ? 'B' : 'A') + payload.slice(1);
    expectInvalidCursor(() =>
      decodeCursor(`${version}.${flippedPayload}.${mac}`, 'claimed_at', scope, SECRETS),
    );

    // Flip a character in the MAC
    const flippedMac = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
    expectInvalidCursor(() =>
      decodeCursor(`${version}.${payload}.${flippedMac}`, 'claimed_at', scope, SECRETS),
    );

    // Change version prefix
    expectInvalidCursor(() =>
      decodeCursor(`v2.${payload}.${mac}`, 'claimed_at', scope, SECRETS),
    );

    // Truncated token
    expectInvalidCursor(() =>
      decodeCursor(`${version}.${payload}`, 'claimed_at', scope, SECRETS),
    );
  });

  it('rejects reuse across different resources, sort orders, or filter scopes', () => {
    const cursor: ListCursor = {
      order: 'claimed_at',
      at: '2026-03-01T00:00:00.000Z',
      owner: makeOwner(99),
    };
    const scope: CursorScope = {
      resource: 'folders',
      sort: 'claimed_at',
      filters: { templateId: 1 },
    };
    const token = encodeCursor(cursor, scope, SECRETS);

    // Different resource
    expectInvalidCursor(() =>
      decodeCursor(token, 'claimed_at', { ...scope, resource: 'portfolios' }, SECRETS),
    );

    // Different sort
    expectInvalidCursor(() =>
      decodeCursor(token, 'claimed_at', { ...scope, sort: 'updated_at' }, SECRETS),
    );

    // Different filter value
    expectInvalidCursor(() =>
      decodeCursor(token, 'claimed_at', { ...scope, filters: { templateId: 2 } }, SECRETS),
    );

    // Different order argument
    expectInvalidCursor(() => decodeCursor(token, 'updated_at', scope, SECRETS));
  });

  it('supports seamless key rotation via CURSOR_SECRET_PREVIOUS', () => {
    const cursor: ListCursor = {
      order: 'minted_at',
      at: '2026-04-01T00:00:00.000Z',
      owner: makeOwner(7),
    };
    const scope: CursorScope = { resource: 'portfolios', sort: 'minted_at' };

    // Signed with old primary key
    const oldToken = encodeCursor(cursor, scope, { primary: SECRETS.previous! });

    // Verified after rotating to new primary + old as previous
    expect(decodeCursor(oldToken, 'minted_at', scope, SECRETS)).toEqual(cursor);

    // Rejected once previous key is retired
    expectInvalidCursor(() =>
      decodeCursor(oldToken, 'minted_at', scope, { primary: SECRETS.primary }),
    );
  });
});
