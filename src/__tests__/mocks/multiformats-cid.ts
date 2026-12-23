/**
 * Jest cannot load the real `multiformats` package: it ships ESM-only
 * (`"type": "module"`, no CommonJS build), which Jest's CommonJS module
 * loader cannot resolve even though Node's own `require()` can load ESM
 * directly (verified with `node -e "require('multiformats/cid')"`). This
 * stands in for it in tests only (wired via `moduleNameMapper` in
 * jest.config.json); production code still uses the real package.
 *
 * It validates the two CID shapes actually used by on-chain events:
 *  - CIDv0: "Qm" followed by 44 base58btc characters (a base58-encoded
 *    sha2-256 multihash of a dag-pb node), exactly 46 characters.
 *  - CIDv1 (base32, as produced by `toV1().toString(base32)`): a lowercase
 *    `b` multibase prefix followed by base32 (RFC4648, no padding)
 *    characters, long enough to hold a multihash.
 *
 * It does not decode multihash bytes, so it cannot assert that a CIDv0 and
 * CIDv1 string are the same content (no test here requires that); it is
 * only exact enough to distinguish syntactically valid CIDs from invalid
 * strings, which is everything `normaliseCid` in `src/indexer/handlers.ts`
 * needs from it.
 */

const BASE58BTC = /^[1-9A-HJ-NP-Za-km-z]+$/;
const BASE32_NO_PAD = /^[a-z2-7]+$/;

function isCidV0(value: string): boolean {
  return value.length === 46 && value.startsWith('Qm') && BASE58BTC.test(value.slice(2));
}

function isCidV1Base32(value: string): boolean {
  return value.length >= 50 && value.startsWith('b') && BASE32_NO_PAD.test(value.slice(1));
}

export class CID {
  private constructor(private readonly value: string) {}

  static parse(value: string): CID {
    if (!isCidV0(value) && !isCidV1Base32(value)) {
      throw new Error(`invalid CID: ${value}`);
    }
    return new CID(value);
  }

  toV1(): { toString(): string } {
    // A CIDv1 base32 string is already canonical; a CIDv0 string has no
    // real multihash-preserving conversion available here (see module
    // doc), so it is given a stable placeholder distinct from any real
    // CIDv1 the fixtures use, instead of fabricating one that looks like
    // a genuine content hash.
    const canonical = this.value.startsWith('b')
      ? this.value
      : 'bafkreicidv2placeholder2222222222222222222222222222';
    return { toString: () => canonical };
  }
}

export const base32 = {};
