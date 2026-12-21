import { createHash } from 'node:crypto';

/**
 * Trustless IPFS content verification.
 *
 * Remote gateways are asked for a CAR stream (`Accept: application/vnd.ipld.car`).
 * Every block is hashed and checked against the CID carried in the CAR block
 * before any bytes are released. The root CID in the CAR header must match the
 * CID the client asked for, and DAG-PB/UnixFS directories and files are resolved
 * from the verified blocks only.
 *
 * The parser is incremental: it holds one block at a time (not the whole file),
 * so multi-block files stream to the client while later blocks are still being
 * verified. If a later block is tampered with, the generator throws and the
 * caller aborts the response.
 */

export class IpfsVerificationError extends Error {
  readonly code: string;
  constructor(message: string, code = 'verification_failed') {
    super(message);
    this.name = 'IpfsVerificationError';
    this.code = code;
  }
}

export class IpfsNotFoundError extends Error {
  constructor(message = 'Content not found') {
    super(message);
    this.name = 'IpfsNotFoundError';
  }
}

export interface CidInfo {
  version: 0 | 1;
  codec: number;
  /** Full binary multihash (code, length, digest). */
  multihash: Uint8Array;
  hashCode: number;
  digest: Uint8Array;
  /** Canonical binary CID bytes (v1 layout, or raw multihash for CIDv0). */
  bytes: Uint8Array;
}

export interface VerifiedBlock {
  cid: CidInfo;
  bytes: Uint8Array;
}

/** Counters for observability and tests. */
export const ipfsVerificationStats = {
  verifiedBlocks: 0,
  verifiedRequests: 0,
  verificationFailures: 0,
};

// ---------------------------------------------------------------------------
// Varints, base encodings, CID decoding
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function encodeVarint(value: number | bigint): Uint8Array {
  let n = BigInt(value);
  if (n < 0n) throw new RangeError('varint must be non-negative');
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Uint8Array.from(out);
}

export function decodeVarint(bytes: Uint8Array, offset = 0): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= bytes.length) throw new IpfsVerificationError('truncated varint', 'malformed_car');
    const byte = bytes[pos];
    if (byte === undefined) throw new IpfsVerificationError('truncated varint', 'malformed_car');
    pos++;
    // Keep values within JS safe integer range.
    if (shift > 49) throw new IpfsVerificationError('varint too large', 'malformed_car');
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7;
  }
}

function base32Decode(input: string): Uint8Array {
  const str = input.toLowerCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of str) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) throw new IpfsVerificationError(`invalid base32 character: ${char}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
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
      out += BASE32_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base58Decode(input: string): Uint8Array {
  const bytes: number[] = [0];
  for (const char of input) {
    const idx = BASE58_ALPHABET.indexOf(char);
    if (idx === -1) throw new IpfsVerificationError(`invalid base58 character: ${char}`);
    let carry = idx;
    for (let i = 0; i < bytes.length; i++) {
      carry += (bytes[i] ?? 0) * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const char of input) {
    if (char !== '1') break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function parseMultihash(
  bytes: Uint8Array,
  offset: number
): { multihash: Uint8Array; hashCode: number; digest: Uint8Array; next: number } {
  const code = decodeVarint(bytes, offset);
  const length = decodeVarint(bytes, code.next);
  const start = length.next;
  const end = start + length.value;
  if (end > bytes.length) throw new IpfsVerificationError('truncated multihash', 'malformed_cid');
  return {
    multihash: bytes.slice(offset, end),
    hashCode: code.value,
    digest: bytes.slice(start, end),
    next: end,
  };
}

/** Parse a binary CID (CIDv0 or CIDv1) from the start of `bytes`. */
export function parseCidBytes(bytes: Uint8Array, offset = 0): { cid: CidInfo; next: number } {
  // CIDv0 is a bare sha2-256 multihash: 0x12 0x20 <32 bytes>.
  if (
    offset + 2 <= bytes.length &&
    bytes[offset] === 0x12 &&
    bytes[offset + 1] === 0x20 &&
    offset + 34 <= bytes.length
  ) {
    const mh = parseMultihash(bytes, offset);
    return {
      cid: {
        version: 0,
        codec: 0x70,
        multihash: mh.multihash,
        hashCode: mh.hashCode,
        digest: mh.digest,
        bytes: mh.multihash,
      },
      next: mh.next,
    };
  }

  const version = decodeVarint(bytes, offset);
  if (version.value !== 1) {
    throw new IpfsVerificationError(`unsupported CID version ${version.value}`, 'malformed_cid');
  }
  const codec = decodeVarint(bytes, version.next);
  const mh = parseMultihash(bytes, codec.next);
  return {
    cid: {
      version: 1,
      codec: codec.value,
      multihash: mh.multihash,
      hashCode: mh.hashCode,
      digest: mh.digest,
      bytes: bytes.slice(offset, mh.next),
    },
    next: mh.next,
  };
}

/** Parse a CID string (CIDv0 base58btc or CIDv1 multibase). */
export function parseCidString(cid: string): CidInfo {
  const trimmed = cid.trim();
  if (trimmed.startsWith('Qm')) {
    return parseCidBytes(base58Decode(trimmed)).cid;
  }
  if (trimmed.startsWith('b') || trimmed.startsWith('B')) {
    const bytes = base32Decode(trimmed.slice(1));
    return parseCidBytes(bytes).cid;
  }
  // Hex/base58btc alternatives are rejected: this service only accepts
  // CIDv0 (Qm...) and CIDv1 base32 (b...), matching the route validator.
  throw new IpfsVerificationError(`unsupported CID encoding: ${cid}`, 'invalid_cid');
}

/** Encode a CID as canonical CIDv1 base32 (used by tests and tooling). */
export function cidToString(cid: Pick<CidInfo, 'codec' | 'multihash'>): string {
  const bytes = new Uint8Array([...encodeVarint(1), ...encodeVarint(cid.codec), ...cid.multihash]);
  return `b${base32Encode(bytes)}`;
}

function sameCid(a: CidInfo, b: CidInfo): boolean {
  return a.version === b.version && a.codec === b.codec && bytesEqual(a.multihash, b.multihash);
}

// ---------------------------------------------------------------------------
// Hashing and block verification
// ---------------------------------------------------------------------------

function hashForCode(hashCode: number, data: Uint8Array): Uint8Array {
  if (hashCode === 0x12) return new Uint8Array(createHash('sha256').update(data).digest());
  if (hashCode === 0x13) return new Uint8Array(createHash('sha512').update(data).digest());
  if (hashCode === 0x00) return data; // identity
  throw new IpfsVerificationError(
    `unsupported multihash code 0x${hashCode.toString(16)}`,
    'unsupported_hash'
  );
}

/** Verify that `data` hashes to the digest in `cid`; throws on mismatch. */
export function verifyBlockData(cid: CidInfo, data: Uint8Array): void {
  const actual = hashForCode(cid.hashCode, data);
  if (!bytesEqual(actual, cid.digest)) {
    throw new IpfsVerificationError(`block digest mismatch for ${cidToString(cid)}`, 'hash_mismatch');
  }
}

/** Compute a CIDv1 string for content bytes (helper for fixtures/tests). */
export function computeCid(bytes: Uint8Array, codec = 0x55, hashCode = 0x12): string {
  const digest = hashForCode(hashCode, bytes);
  const mh = new Uint8Array([...encodeVarint(hashCode), ...encodeVarint(digest.length), ...digest]);
  return cidToString({ codec, multihash: mh });
}

// ---------------------------------------------------------------------------
// CAR streaming reader
// ---------------------------------------------------------------------------

/** Minimal CBOR decoder (enough for CAR headers: maps, arrays, byte strings, ints, tags). */
function decodeCbor(bytes: Uint8Array, offset = 0): { value: unknown; next: number } {
  if (offset >= bytes.length) throw new IpfsVerificationError('truncated CBOR', 'malformed_car');
  const initial = bytes[offset];
  if (initial === undefined) throw new IpfsVerificationError('truncated CBOR', 'malformed_car');
  const major = initial >> 5;
  const additional = initial & 0x1f;
  let pos = offset + 1;
  let length = additional;
  if (additional === 24) {
    if (pos >= bytes.length) throw new IpfsVerificationError('truncated CBOR', 'malformed_car');
    length = bytes[pos] ?? 0;
    pos++;
  } else if (additional === 25) {
    length = ((bytes[pos] ?? 0) << 8) | (bytes[pos + 1] ?? 0);
    pos += 2;
  } else if (additional === 26) {
    length =
      (((bytes[pos] ?? 0) << 24) |
        ((bytes[pos + 1] ?? 0) << 16) |
        ((bytes[pos + 2] ?? 0) << 8) |
        (bytes[pos + 3] ?? 0)) >>>
      0;
    pos += 4;
  } else if (additional >= 28) {
    throw new IpfsVerificationError('unsupported CBOR length', 'malformed_car');
  }
  switch (major) {
    case 0:
      return { value: length, next: pos };
    case 2: {
      if (pos + length > bytes.length)
        throw new IpfsVerificationError('truncated CBOR bytes', 'malformed_car');
      return { value: bytes.slice(pos, pos + length), next: pos + length };
    }
    case 3: {
      if (pos + length > bytes.length)
        throw new IpfsVerificationError('truncated CBOR string', 'malformed_car');
      return { value: Buffer.from(bytes.slice(pos, pos + length)).toString('utf8'), next: pos + length };
    }
    case 4: {
      const arr: unknown[] = [];
      let cur = pos;
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(bytes, cur);
        arr.push(item.value);
        cur = item.next;
      }
      return { value: arr, next: cur };
    }
    case 5: {
      const map = new Map<unknown, unknown>();
      let cur = pos;
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(bytes, cur);
        const val = decodeCbor(bytes, key.next);
        map.set(key.value, val.value);
        cur = val.next;
      }
      return { value: map, next: cur };
    }
    case 6: {
      // Tag (CIDs use tag 42 wrapping the binary CID bytes).
      const inner = decodeCbor(bytes, pos);
      return { value: { tag: length, value: inner.value }, next: inner.next };
    }
    case 7:
      return { value: additional === 20 ? false : additional === 21 ? true : null, next: pos };
    default:
      throw new IpfsVerificationError(`unsupported CBOR major type ${major}`, 'malformed_car');
  }
}

class ByteStreamReader {
  private iterator: AsyncIterator<Uint8Array>;
  private buffer: Uint8Array = new Uint8Array(0);
  private done = false;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return this.buffer.length > 0;
    const next = await this.iterator.next();
    if (next.done) {
      this.done = true;
      return this.buffer.length > 0;
    }
    const chunk =
      next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value as ArrayBufferLike);
    if (this.buffer.length === 0) {
      this.buffer = chunk;
    } else {
      const merged = new Uint8Array(this.buffer.length + chunk.length);
      merged.set(this.buffer, 0);
      merged.set(chunk, this.buffer.length);
      this.buffer = merged;
    }
    return true;
  }

  /** Read exactly `count` bytes, or return null at clean EOF. */
  async readExactly(count: number): Promise<Uint8Array | null> {
    while (this.buffer.length < count) {
      if (!(await this.fill())) {
        if (this.buffer.length === 0) return null;
        throw new IpfsVerificationError('unexpected end of CAR stream', 'malformed_car');
      }
    }
    const out = this.buffer.slice(0, count);
    this.buffer = this.buffer.slice(count);
    return out;
  }

  /** Read a varint from the stream. */
  async readVarint(): Promise<number | null> {
    let value = 0;
    let shift = 0;
    for (;;) {
      const one = await this.readExactly(1);
      if (one === null) {
        if (shift === 0) return null;
        throw new IpfsVerificationError('truncated varint', 'malformed_car');
      }
      const byte = one[0] ?? 0;
      if (shift > 49) throw new IpfsVerificationError('varint too large', 'malformed_car');
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return value;
      shift += 7;
    }
  }

  async close(): Promise<void> {
    try {
      await this.iterator.return?.();
    } catch {
      // ignore
    }
  }
}

class VerifiedCarReader {
  private reader: ByteStreamReader;
  private initialized = false;
  private rootCids: CidInfo[] = [];
  private finished = false;

  constructor(
    source: AsyncIterable<Uint8Array>,
    private readonly expectedRoot: CidInfo
  ) {
    this.reader = new ByteStreamReader(source);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const headerLength = await this.reader.readVarint();
    if (headerLength === null || headerLength === 0) {
      throw new IpfsVerificationError('empty CAR stream', 'malformed_car');
    }
    const headerBytes = await this.reader.readExactly(headerLength);
    if (!headerBytes) throw new IpfsVerificationError('truncated CAR header', 'malformed_car');
    let header: unknown;
    try {
      header = decodeCbor(headerBytes).value;
    } catch (err) {
      if (err instanceof IpfsVerificationError) throw err;
      throw new IpfsVerificationError('invalid CAR header', 'malformed_car');
    }
    const map = header instanceof Map ? header : null;
    if (!map) throw new IpfsVerificationError('invalid CAR header', 'malformed_car');
    const version = map.get('version');
    if (version !== 1) throw new IpfsVerificationError('unsupported CAR version', 'malformed_car');
    const roots = map.get('roots');
    if (!Array.isArray(roots) || roots.length === 0) {
      throw new IpfsVerificationError('CAR header has no roots', 'malformed_car');
    }
    this.rootCids = roots.map((root) => {
      const value =
        root && typeof root === 'object' && 'value' in (root as Record<string, unknown>)
          ? (root as { value: unknown }).value
          : root;
      if (!(value instanceof Uint8Array)) {
        throw new IpfsVerificationError('invalid CAR root entry', 'malformed_car');
      }
      return parseCidBytes(value).cid;
    });
    const matches = this.rootCids.some((root) => sameCid(root, this.expectedRoot));
    if (!matches) {
      throw new IpfsVerificationError('CAR header root does not match requested CID', 'root_mismatch');
    }
  }

  /** Read, verify, and return the next block; null at end of CAR. */
  async nextBlock(): Promise<VerifiedBlock | null> {
    await this.init();
    if (this.finished) return null;
    const sectionLength = await this.reader.readVarint();
    if (sectionLength === null) {
      this.finished = true;
      await this.reader.close();
      return null;
    }
    if (sectionLength === 0) throw new IpfsVerificationError('zero-length CAR section', 'malformed_car');
    const section = await this.reader.readExactly(sectionLength);
    if (!section) throw new IpfsVerificationError('truncated CAR section', 'malformed_car');
    // Parse the CID at the start of the section, then the block data is the rest.
    let parsed: { cid: CidInfo; next: number };
    try {
      parsed = parseCidBytes(section);
    } catch (err) {
      throw new IpfsVerificationError(
        `invalid block CID in CAR: ${err instanceof Error ? err.message : String(err)}`,
        'malformed_car'
      );
    }
    const data = section.slice(parsed.next);
    try {
      verifyBlockData(parsed.cid, data);
    } catch (err) {
      ipfsVerificationStats.verificationFailures++;
      throw err;
    }
    ipfsVerificationStats.verifiedBlocks++;
    return { cid: parsed.cid, bytes: data };
  }

  async close(): Promise<void> {
    this.finished = true;
    await this.reader.close();
  }
}

// ---------------------------------------------------------------------------
// DAG-PB / UnixFS decoding
// ---------------------------------------------------------------------------

export interface PbLink {
  cid: CidInfo;
  name: string;
  tsize: number;
}

export interface PbNode {
  data: Uint8Array | null;
  links: PbLink[];
}

function decodeProtobufFields(
  bytes: Uint8Array
): Array<{ field: number; wire: number; value: Uint8Array | number }> {
  const fields: Array<{ field: number; wire: number; value: Uint8Array | number }> = [];
  let offset = 0;
  while (offset < bytes.length) {
    const key = decodeVarint(bytes, offset);
    offset = key.next;
    const field = key.value >> 3;
    const wire = key.value & 7;
    if (wire === 0) {
      const value = decodeVarint(bytes, offset);
      offset = value.next;
      fields.push({ field, wire, value: value.value });
    } else if (wire === 2) {
      const len = decodeVarint(bytes, offset);
      offset = len.next;
      const end = offset + len.value;
      if (end > bytes.length) throw new IpfsVerificationError('truncated protobuf field', 'malformed_dag');
      fields.push({ field, wire, value: bytes.slice(offset, end) });
      offset = end;
    } else {
      throw new IpfsVerificationError(`unsupported protobuf wire type ${wire}`, 'malformed_dag');
    }
  }
  return fields;
}

/** Decode a DAG-PB node into its data field and links. */
export function decodeDagPb(bytes: Uint8Array): PbNode {
  let data: Uint8Array | null = null;
  const links: PbLink[] = [];
  for (const field of decodeProtobufFields(bytes)) {
    if (field.field === 1 && field.wire === 2 && field.value instanceof Uint8Array) {
      data = field.value;
    } else if (field.field === 2 && field.wire === 2 && field.value instanceof Uint8Array) {
      let cid: CidInfo | null = null;
      let name = '';
      let tsize = 0;
      for (const linkField of decodeProtobufFields(field.value)) {
        if (linkField.field === 1 && linkField.wire === 2 && linkField.value instanceof Uint8Array) {
          cid = parseCidBytes(linkField.value).cid;
        } else if (linkField.field === 2 && linkField.wire === 2 && linkField.value instanceof Uint8Array) {
          name = Buffer.from(linkField.value).toString('utf8');
        } else if (linkField.field === 3 && linkField.wire === 0 && typeof linkField.value === 'number') {
          tsize = linkField.value;
        }
      }
      if (cid) links.push({ cid, name, tsize });
    }
  }
  return { data, links };
}

export interface UnixFsData {
  type: number;
  data: Uint8Array | null;
  filesize: number | null;
  blocksizes: number[];
}

export function decodeUnixFs(bytes: Uint8Array): UnixFsData {
  let type = 0;
  let data: Uint8Array | null = null;
  let filesize: number | null = null;
  const blocksizes: number[] = [];
  for (const field of decodeProtobufFields(bytes)) {
    if (field.field === 1 && field.wire === 0 && typeof field.value === 'number') type = field.value;
    else if (field.field === 2 && field.wire === 2 && field.value instanceof Uint8Array) data = field.value;
    else if (field.field === 3 && field.wire === 0 && typeof field.value === 'number') filesize = field.value;
    else if (field.field === 4 && field.wire === 0 && typeof field.value === 'number')
      blocksizes.push(field.value);
  }
  return { type, data, filesize, blocksizes };
}

// ---------------------------------------------------------------------------
// Streaming extraction of a path from a verified CAR
// ---------------------------------------------------------------------------

interface TreeReader {
  car: VerifiedCarReader;
  cache: Map<string, VerifiedBlock>;
  drained: boolean;
  /** Read blocks until one matching `cid` arrives. */
  get(cid: CidInfo): Promise<VerifiedBlock>;
  nextInOrder(): Promise<VerifiedBlock | null>;
}

function cidKey(cid: CidInfo): string {
  return cidToString({ codec: cid.codec, multihash: cid.multihash });
}

async function createTreeReader(car: VerifiedCarReader): Promise<TreeReader> {
  const cache = new Map<string, VerifiedBlock>();
  let pending: VerifiedBlock | null = null;
  const reader: TreeReader = {
    car,
    cache,
    drained: false,
    async get(cid) {
      const key = cidKey(cid);
      const cached = cache.get(key);
      if (cached) {
        cache.delete(key);
        return cached;
      }
      while (!reader.drained) {
        const block = await car.nextBlock();
        if (!block) {
          reader.drained = true;
          break;
        }
        if (sameCid(block.cid, cid)) return block;
        cache.set(cidKey(block.cid), block);
      }
      throw new IpfsVerificationError(`missing verified block ${key}`, 'missing_block');
    },
    async nextInOrder() {
      if (pending) {
        const block = pending;
        pending = null;
        return block;
      }
      if (reader.drained) return null;
      const block = await car.nextBlock();
      if (!block) {
        reader.drained = true;
        return null;
      }
      return block;
    },
  };
  return reader;
}

function isUnixFsFile(cid: CidInfo, node: PbNode | null, unixfs: UnixFsData | null): boolean {
  if (cid.codec === 0x55) return true; // raw block is a file leaf
  if (unixfs && (unixfs.type === 2 || unixfs.type === 0)) return true;
  return Boolean(node && node.links.length > 0 && !unixfs);
}

/**
 * Verify a CAR stream against `rootCid` and yield the bytes of `subPath` in
 * file order. Blocks are verified before any of their bytes are yielded; the
 * stream is drained at the end so trailing tampered blocks fail the request.
 */
export async function* verifyCarSource(
  source: AsyncIterable<Uint8Array>,
  rootCidString: string,
  subPath = ''
): AsyncGenerator<Uint8Array> {
  const rootCid = parseCidString(rootCidString);
  const car = new VerifiedCarReader(source, rootCid);
  const tree = await createTreeReader(car);

  try {
    await car.init();

    const segments = subPath
      .split('/')
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    for (const segment of segments) {
      if (segment === '.' || segment === '..') {
        throw new IpfsVerificationError('unsafe path segment', 'invalid_path');
      }
    }

    let currentCid = rootCid;
    let currentBlock = await tree.get(currentCid);

    // Resolve directories (including HAMT-free DAG-PB directories) segment by
    // segment. Directory nodes are small and fully verified before use.
    for (const segment of segments) {
      if (currentCid.codec !== 0x70) {
        throw new IpfsNotFoundError('Path does not exist under CID');
      }
      const node = decodeDagPb(currentBlock.bytes);
      const link = node.links.find((entry) => entry.name === segment);
      if (!link) throw new IpfsNotFoundError('Path not found in IPFS directory');
      currentCid = link.cid;
      currentBlock = await tree.get(currentCid);
    }

    const unixfsOf = (block: VerifiedBlock): UnixFsData | null => {
      if (block.cid.codec !== 0x70) return null;
      const node = decodeDagPb(block.bytes);
      return node.data ? decodeUnixFs(node.data) : null;
    };

    const unixfs = unixfsOf(currentBlock);
    const node = currentCid.codec === 0x70 ? decodeDagPb(currentBlock.bytes) : null;

    if (unixfs && unixfs.type === 1) {
      throw new IpfsNotFoundError('Requested path is a directory, not a file');
    }

    if (currentCid.codec === 0x55) {
      yield currentBlock.bytes;
    } else if (node && node.links.length > 0) {
      // Multi-block UnixFS file: links point at leaf chunks in order.
      for (const link of node.links) {
        const block = await tree.get(link.cid);
        const childUnixfs = unixfsOf(block);
        const chunk =
          block.cid.codec === 0x55
            ? block.bytes
            : (childUnixfs?.data ?? (childUnixfs ? new Uint8Array(0) : block.bytes));
        if (chunk.length > 0) yield chunk;
        // Multi-level trees (rare for our files): recurse inline.
        if (childUnixfs && childUnixfs.type === 2 && childUnixfs.data === null) {
          const childNode = decodeDagPb(block.bytes);
          for (const nested of childNode.links) {
            const nestedBlock = await tree.get(nested.cid);
            const nestedUnixfs = unixfsOf(nestedBlock);
            const nestedChunk =
              nestedBlock.cid.codec === 0x55 ? nestedBlock.bytes : (nestedUnixfs?.data ?? new Uint8Array(0));
            if (nestedChunk.length > 0) yield nestedChunk;
          }
        }
      }
    } else if (unixfs?.data && unixfs.data.length > 0) {
      yield unixfs.data;
    } else if (isUnixFsFile(currentCid, node, unixfs) && currentBlock.bytes.length > 0) {
      yield currentBlock.bytes;
    }

    // Drain and verify every remaining block so a tampered tail cannot be
    // hidden after the file bytes.
    while (!tree.drained) {
      const block = await car.nextBlock();
      if (!block) break;
    }
    ipfsVerificationStats.verifiedRequests++;
  } finally {
    await car.close();
  }
}

export interface VerifiedGatewayFetchOptions {
  gateway: string;
  cid: string;
  subPath?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface VerifiedGatewayResponse {
  status: number;
  /** Async iterator over verified file chunks. */
  chunks: AsyncGenerator<Uint8Array>;
  /** Expected file size from UnixFS metadata/root, if known. */
  contentLength?: number;
}

async function* webStreamToAsyncIterable(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value && value.length > 0) yield value;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

/**
 * Fetch a CID (and optional path) from a remote gateway as a CAR, returning a
 * generator that only yields bytes after every containing block is verified.
 */
export async function fetchVerifiedFromGateway(
  options: VerifiedGatewayFetchOptions
): Promise<VerifiedGatewayResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = options.gateway.replace(/\/+$/, '');
  const path = (options.subPath ?? '')
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const url = `${base}/${encodeURIComponent(options.cid)}${path ? `/${path}` : ''}`;

  const response = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.ipld.car' },
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (response.status === 404) {
    throw new IpfsNotFoundError('Content not found on IPFS gateway');
  }
  if (!response.ok) {
    throw new Error(`IPFS gateway returned status ${response.status}`);
  }
  if (!response.body) {
    throw new IpfsVerificationError('IPFS gateway returned an empty CAR response', 'malformed_car');
  }
  const source = webStreamToAsyncIterable(response.body as ReadableStream<Uint8Array>);
  const chunks = verifyCarSource(source, options.cid, options.subPath ?? '');
  return { status: response.status, chunks };
}

/** True when the URL points at a local Kubo node (trusted fallback mode). */
export function isLocalKuboUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** True when the operator explicitly trusts the upstream (legacy fallback). */
export function trustUpstreamFromEnv(
  env: Pick<NodeJS.ProcessEnv, string> = process.env,
  apiUrl?: string
): boolean {
  if (env['IPFS_TRUST_UPSTREAM'] === '1' || env['IPFS_TRUST_UPSTREAM'] === 'true') return true;
  if (env['IPFS_VERIFY_UPSTREAM'] === '0' || env['IPFS_VERIFY_UPSTREAM'] === 'false') return true;
  if (apiUrl && isLocalKuboUrl(apiUrl)) return true;
  return false;
}
