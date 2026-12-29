import { Address, Keypair, xdr } from '@stellar/stellar-base';
import fc from 'fast-check';
import { decodeEvent, decodeTopic, EventDecodeError } from '../indexer/decode';

/**
 * Property-based fuzz tests for the event decoder.
 *
 * `decodeEvent` and `decodeTopic` parse untrusted XDR from the network. Any
 * exception other than `EventDecodeError` would abort the whole page and block
 * indexing (a poison pill). These tests assert that *arbitrary* input only ever
 * yields a valid `DecodedEvent`, `null`, or an `EventDecodeError`.
 *
 * The case count is configurable via `FUZZ_CASES` so CI can run a short budget
 * and a nightly job can run a longer one.
 */

const FUZZ_CASES = (() => {
  const parsed = Number.parseInt(process.env['FUZZ_CASES'] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10_000;
})();

const KNOWN_TOPICS = [
  'init',
  'adm_add',
  'adm_rm',
  'folder_cl',
  'tmpl_reg',
  'tmpl_set',
  'port_mint',
  'port_upd',
  'port_xfer',
];

/** Random bytes, biased toward short and empty inputs. */
const arbitraryBytes: fc.Arbitrary<Buffer> = fc
  .oneof(
    fc.constant(Buffer.alloc(0)),
    fc.uint8Array({ minLength: 0, maxLength: 16 }),
    fc.uint8Array({ minLength: 0, maxLength: 64 }),
    fc.uint8Array({ minLength: 0, maxLength: 256 })
  )
  .map((arr) => Buffer.from(arr));

/** A random, well-formed ScVal tree. */
const arbitraryScVal: fc.Arbitrary<xdr.ScVal> = fc.letrec<{ scval: xdr.ScVal }>((tie) => ({
  scval: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    // Primitives
    fc.constant(xdr.ScVal.scvVoid()),
    fc.boolean().map((b) => xdr.ScVal.scvBool(b)),
    fc
      .bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n })
      .map((n) => xdr.ScVal.scvI64(xdr.Int64.fromString(n.toString()))),
    fc
      .bigInt({ min: 0n, max: 2n ** 64n - 1n })
      .map((n) => xdr.ScVal.scvU64(xdr.Uint64.fromString(n.toString()))),
    fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }).map((n) => xdr.ScVal.scvI32(n)),
    fc.integer({ min: 0, max: 2 ** 32 - 1 }).map((n) => xdr.ScVal.scvU32(n)),
    fc.uint8Array({ minLength: 0, maxLength: 64 }).map((arr) => xdr.ScVal.scvBytes(Buffer.from(arr))),
    fc.string({ maxLength: 64 }).map((s) => xdr.ScVal.scvString(Buffer.from(s, 'utf8'))),
    fc.uint8Array({ minLength: 32, maxLength: 32 }).map((arr) => xdr.ScVal.scvBytes(Buffer.from(arr))),
    // Symbols
    fc.stringMatching(/^[a-zA-Z0-9_]{0,32}$/).map((s) => xdr.ScVal.scvSymbol(s)),
    // Addresses
    fc
      .uint8Array({ minLength: 32, maxLength: 32 })
      .map((arr) =>
        xdr.ScVal.scvAddress(
          xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(Buffer.from(arr)))
        )
      ),
    fc
      .uint8Array({ minLength: 32, maxLength: 32 })
      .map((arr) => xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeContract(Buffer.from(arr)))),
    // Vectors
    fc.array(tie('scval'), { maxLength: 4 }).map((vals) => xdr.ScVal.scvVec(vals)),
    // Maps
    fc
      .array(fc.tuple(tie('scval'), tie('scval')), { maxLength: 4 })
      .map((entries) => xdr.ScVal.scvMap(entries.map(([k, v]) => new xdr.ScMapEntry({ key: k, val: v }))))
  ),
})).scval;

const toBase64 = (value: xdr.ScVal) => value.toXDR('base64');

/** Base64 as the RPC sends it: a well-formed ScVal, or bytes that may not decode at all. */
const arbitraryXdr: fc.Arbitrary<string> = fc.oneof(
  arbitraryScVal.map(toBase64),
  arbitraryBytes.map((bytes) => bytes.toString('base64')),
  fc.string({ maxLength: 64 })
);

/** Biased towards the topics the decoder handles, so the field decoding is fuzzed too. */
const arbitraryTopic: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(...KNOWN_TOPICS).map((topic) => toBase64(xdr.ScVal.scvSymbol(topic))),
  arbitraryXdr
);

const arbitraryValue: fc.Arbitrary<string> = fc.oneof(
  fc.array(arbitraryScVal, { maxLength: 4 }).map((fields) => toBase64(xdr.ScVal.scvVec(fields))),
  arbitraryXdr
);

/** Runs `fn`; any error other than EventDecodeError fails the test. */
function decodeOrNull<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (err) {
    if (err instanceof EventDecodeError) return null;
    throw err;
  }
}

describe('decodeEvent / decodeTopic fuzz', () => {
  it('decodeTopic only returns a string or null, or throws EventDecodeError', () => {
    fc.assert(
      fc.property(fc.array(arbitraryTopic, { maxLength: 4 }), (topic) => {
        const decoded = decodeOrNull(() => decodeTopic({ topic }));
        return decoded === null || typeof decoded === 'string';
      }),
      { numRuns: FUZZ_CASES }
    );
  }, 120_000);

  it('decodeEvent only returns a known event or null, or throws EventDecodeError', () => {
    fc.assert(
      fc.property(fc.array(arbitraryTopic, { maxLength: 4 }), arbitraryValue, (topic, value) => {
        const decoded = decodeOrNull(() => decodeEvent({ topic, value }));
        return decoded === null || KNOWN_TOPICS.includes(decoded.topic);
      }),
      { numRuns: FUZZ_CASES }
    );
  }, 120_000);
});

describe('decodeEvent / decodeTopic regression fixtures', () => {
  const init = toBase64(xdr.ScVal.scvSymbol('init'));

  it('returns null for an event without topics', () => {
    expect(decodeEvent({ topic: [], value: '' })).toBeNull();
  });

  it('returns null when the first topic is not a symbol', () => {
    const address = new Address(Keypair.random().publicKey()).toScVal();
    expect(decodeTopic({ topic: [toBase64(address)] })).toBeNull();
  });

  it.each([
    ['an empty topic', { topic: [''], value: '' }],
    ['an empty value', { topic: [init], value: '' }],
    ['truncated XDR', { topic: [init], value: init.slice(0, 8) }],
    ['a vector without elements', { topic: [init], value: toBase64(xdr.ScVal.scvVec([])) }],
    ['an absent vector', { topic: [init], value: toBase64(xdr.ScVal.scvVec(null)) }],
  ])('rejects %s with EventDecodeError', (_name, event) => {
    expect(() => decodeEvent(event)).toThrow(EventDecodeError);
  });

  it('survives a symbol and a string that are not valid UTF-8', () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x00]);
    expect(decodeEvent({ topic: [toBase64(xdr.ScVal.scvSymbol(bytes))], value: '' })).toBeNull();
    const value = toBase64(xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvString(bytes)]));
    const topic = [toBase64(xdr.ScVal.scvSymbol('tmpl_reg'))];
    expect(decodeOrNull(() => decodeEvent({ topic, value }))).toMatchObject({ templateId: 1 });
  });
});
