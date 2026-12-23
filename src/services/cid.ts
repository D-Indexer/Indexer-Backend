import { createHash } from 'node:crypto';

/**
 * CID parsing and normalisation. This is the only place that decides what a
 * canonical CID looks like, so the indexer (which stores CIDs) and the API
 * (which looks them up) can't disagree.
 */

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

const BASE58_MAP = new Map(Array.from(BASE58_ALPHABET, (ch, i) => [ch, i]));

const BASE32_MAP = new Map(Array.from(BASE32_ALPHABET, (ch, i) => [ch, i]));

function base58Decode(input: string): Uint8Array | null {
  if (input.length === 0) return null;
  let zeros = 0;
  while (zeros < input.length && input[zeros] === '1') zeros++;
  const bytes: number[] = [];
  for (const ch of input.slice(zeros)) {
    const val = BASE58_MAP.get(ch);
    if (val === undefined) return null;
    let carry = val;
    for (const [j, byte] of bytes.entries()) {
      carry += byte * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  out.set(bytes.reverse(), zeros);
  return out;
}

function base32Decode(input: string): Uint8Array | null {
  if (input.length === 0) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input) {
    const val = BASE32_MAP.get(ch);
    if (val === undefined) return null;
    value = (value << 5) | val;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET.charAt((value >> bits) & 0x1f);
    }
  }
  if (bits > 0) out += BASE32_ALPHABET.charAt((value << (5 - bits)) & 0x1f);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

const CIDV0_REGEX = /^Qm[1-9A-HJ-NP-Za-km-z]{44}$/;
const CIDV1_REGEX = /^b[a-z2-7]+$/;

export interface ParsedCid {
  version: 0 | 1;
  /** Multihash bytes (code + length + digest). */
  multihash: Uint8Array;
  /** Canonical CIDv1 base32 string. */
  canonical: string;
  /** Hex of the multihash digest, used as the normalised lookup key. */
  digestHex: string;
}

/** Parse a CIDv0 or base32 CIDv1 with a sha2-256 multihash; null when it is anything else. */
export function parseCid(input: string): ParsedCid | null {
  const cid = input.trim();
  if (cid.length === 0) return null;

  // CIDv0: base58btc-encoded sha2-256 multihash, always starts with "Qm".
  if (CIDV0_REGEX.test(cid)) {
    const multihash = base58Decode(cid);
    if (!multihash || multihash.length !== 34) return null;
    if (multihash[0] !== 0x12 || multihash[1] !== 0x20) return null;
    const digest = multihash.subarray(2);
    const v1Bytes = new Uint8Array(2 + multihash.length);
    v1Bytes[0] = 0x01; // CIDv1
    v1Bytes[1] = 0x70; // dag-pb
    v1Bytes.set(multihash, 2);
    return {
      version: 0,
      multihash,
      canonical: 'b' + base32Encode(v1Bytes),
      digestHex: bytesToHex(digest),
    };
  }

  // CIDv1: multibase base32 (lowercase, prefix "b").
  if (CIDV1_REGEX.test(cid)) {
    const bytes = base32Decode(cid.slice(1));
    if (!bytes || bytes.length < 4) return null;
    if (bytes[0] !== 0x01) return null; // must be CIDv1
    // Skip the codec varint.
    let idx = 1;
    while (idx < bytes.length && ((bytes[idx] ?? 0) & 0x80) !== 0) idx++;
    idx++;
    if (idx >= bytes.length) return null;
    const multihash = bytes.subarray(idx);
    if (multihash.length < 2) return null;
    // Multihash code varint (we only support sha2-256 = 0x12).
    if (multihash[0] !== 0x12 || multihash[1] !== 0x20) return null;
    if (multihash.length !== 34) return null;
    const digest = multihash.subarray(2);
    return {
      version: 1,
      multihash,
      canonical: 'b' + base32Encode(bytes),
      digestHex: bytesToHex(digest),
    };
  }

  return null;
}

export interface NormalisedCid {
  /** Canonical CIDv1 base32 form, or null when the input isn't a CID we can parse. */
  cid: string | null;
  /** The original string exactly as emitted on-chain. */
  raw: string;
  valid: boolean;
}

/**
 * Normalise an on-chain CID string to canonical CIDv1 base32. CIDv0 (`Qm...`)
 * and CIDv1 encodings of the same content collapse to one form, so equality
 * checks across the read model don't depend on the encoding. Strings that don't
 * parse are flagged rather than rejected: the contract accepts any string.
 */
export function normaliseCid(raw: string): NormalisedCid {
  const parsed = parseCid(raw);
  return { cid: parsed?.canonical ?? null, raw, valid: parsed !== null };
}

/** Normalised lookup key (hex digest) for a CID, or null if invalid. */
export function cidLookupKey(value: string): string | null {
  return parseCid(value)?.digestHex ?? null;
}

/** Largest file Kubo stores as a single raw leaf with `chunker=size-262144`. */
export const SINGLE_BLOCK_BYTES = 262_144;

/** CIDv1 (raw codec, sha2-256) of a file that fits in one block. */
export function cidV1RawSha256(buffer: Buffer): string {
  const digest = createHash('sha256').update(buffer).digest();
  return 'b' + base32Encode(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), digest]));
}
