import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  IpfsVerificationError,
  computeCid,
  encodeVarint,
  fetchVerifiedFromGateway,
  ipfsVerificationStats,
  parseCidBytes,
  parseCidString,
  verifyCarSource,
} from '../services/ipfsVerify';

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function cborBytes(bytes: Uint8Array): Uint8Array {
  const len = bytes.length;
  if (len < 24) return concat(Uint8Array.from([0x40 | len]), bytes);
  if (len < 256) return concat(Uint8Array.from([0x58, len]), bytes);
  return concat(Uint8Array.from([0x59, len >> 8, len & 0xff]), bytes);
}

function cborText(text: string): Uint8Array {
  const bytes = new TextEncoder().encode(text);
  return concat(Uint8Array.from([0x60 | bytes.length]), bytes);
}

function carHeader(rootCid: string): Uint8Array {
  const rootBytes = parseCidString(rootCid).bytes;
  const header = concat(
    Uint8Array.from([0xa2]),
    cborText('version'),
    Uint8Array.from([0x01]),
    cborText('roots'),
    Uint8Array.from([0x81, 0xd8, 0x2a]),
    cborBytes(rootBytes)
  );
  return concat(encodeVarint(header.length), header);
}

function carSection(cid: string, data: Uint8Array): Uint8Array {
  const cidBytes = parseCidString(cid).bytes;
  return concat(encodeVarint(cidBytes.length + data.length), cidBytes, data);
}

function buildCar(rootCid: string, blocks: Array<{ cid: string; data: Uint8Array }>): Uint8Array {
  return concat(carHeader(rootCid), ...blocks.map((block) => carSection(block.cid, block.data)));
}

async function* byteChunks(bytes: Uint8Array, chunkSize = bytes.length): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.slice(offset, offset + chunkSize);
  }
}

async function collect(source: AsyncGenerator<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of source) parts.push(chunk);
  return concat(...parts);
}

function pbField(field: number, wire: number, payload: Uint8Array): Uint8Array {
  const key = (field << 3) | wire;
  return concat(encodeVarint(key), encodeVarint(payload.length), payload);
}

function pbVarint(field: number, value: number): Uint8Array {
  return concat(encodeVarint((field << 3) | 0), encodeVarint(value));
}

function unixfsFile(size: number): Uint8Array {
  return concat(pbVarint(2, 2), pbVarint(3, size));
}

function dagPbNode(
  unixfs: Uint8Array,
  links: Array<{ cid: string; name: string; size: number }>
): Uint8Array {
  const parts = [pbField(1, 2, unixfs)];
  for (const link of links) {
    const linkBytes = concat(
      pbField(1, 2, parseCidString(link.cid).bytes),
      pbField(2, 2, new TextEncoder().encode(link.name)),
      pbVarint(3, link.size)
    );
    parts.push(pbField(2, 2, linkBytes));
  }
  return concat(...parts);
}

describe('trustless IPFS CAR verification', () => {
  it('verifies a raw block and returns its bytes', async () => {
    const data = new TextEncoder().encode('hello world');
    const cid = computeCid(data, 0x55);
    const car = buildCar(cid, [{ cid, data }]);
    const out = await collect(verifyCarSource(byteChunks(car, 3), cid));
    expect(new TextDecoder().decode(out)).toBe('hello world');
    expect(ipfsVerificationStats.verifiedRequests).toBeGreaterThan(0);
  });

  it('rejects a modified block whose hash does not match the CID', async () => {
    const original = new TextEncoder().encode('hello world');
    const cid = computeCid(original, 0x55);
    const tampered = new TextEncoder().encode('hello w0rld');
    const car = buildCar(cid, [{ cid, data: tampered }]);
    await expect(collect(verifyCarSource(byteChunks(car), cid))).rejects.toBeInstanceOf(
      IpfsVerificationError
    );
  });

  it('rejects a CAR whose header root differs from the requested CID', async () => {
    const data = new TextEncoder().encode('hello world');
    const cid = computeCid(data, 0x55);
    const otherCid = computeCid(new TextEncoder().encode('other'), 0x55);
    const car = buildCar(otherCid, [{ cid: otherCid, data: new TextEncoder().encode('other') }]);
    await expect(collect(verifyCarSource(byteChunks(car), cid))).rejects.toMatchObject({
      code: 'root_mismatch',
    });
  });

  it('streams a multi-block UnixFS file in order and aborts on a tampered later block', async () => {
    const leaves = [new TextEncoder().encode('hello '), new TextEncoder().encode('world')];
    const leafCids = leaves.map((leaf) => computeCid(leaf, 0x55));
    const rootBytes = dagPbNode(
      unixfsFile(11),
      leafCids.map((cid, index) => ({ cid, name: '', size: leaves[index]!.length }))
    );
    const rootCid = computeCid(rootBytes, 0x70);

    const goodCar = buildCar(rootCid, [
      { cid: rootCid, data: rootBytes },
      { cid: leafCids[0]!, data: leaves[0]! },
      { cid: leafCids[1]!, data: leaves[1]! },
    ]);
    const verified = await collect(verifyCarSource(byteChunks(goodCar, 5), rootCid));
    expect(new TextDecoder().decode(verified)).toBe('hello world');

    // Tamper with the second leaf: the first chunk may arrive, but the request
    // must fail and never complete.
    const tamperedLeaf = new TextEncoder().encode('w0rld');
    const badCar = buildCar(rootCid, [
      { cid: rootCid, data: rootBytes },
      { cid: leafCids[0]!, data: leaves[0]! },
      { cid: leafCids[1]!, data: tamperedLeaf },
    ]);
    const chunks: string[] = [];
    await expect(
      (async () => {
        for await (const chunk of verifyCarSource(byteChunks(badCar, 5), rootCid)) {
          chunks.push(new TextDecoder().decode(chunk));
        }
      })()
    ).rejects.toBeInstanceOf(IpfsVerificationError);
    expect(chunks.join('')).not.toBe('hello world');
  });

  it('yields the first verified chunk before consuming the whole CAR', async () => {
    const leaves = [new TextEncoder().encode('a'.repeat(100)), new TextEncoder().encode('b'.repeat(100))];
    const leafCids = leaves.map((leaf) => computeCid(leaf, 0x55));
    const rootBytes = dagPbNode(
      unixfsFile(200),
      leafCids.map((cid, index) => ({ cid, name: '', size: leaves[index]!.length }))
    );
    const rootCid = computeCid(rootBytes, 0x70);
    const car = buildCar(rootCid, [
      { cid: rootCid, data: rootBytes },
      { cid: leafCids[0]!, data: leaves[0]! },
      { cid: leafCids[1]!, data: leaves[1]! },
    ]);

    let pulled = 0;
    async function* tracked(): AsyncGenerator<Uint8Array> {
      for (let offset = 0; offset < car.length; offset += 4) {
        const chunk = car.slice(offset, offset + 4);
        pulled += chunk.length;
        yield chunk;
      }
    }
    const generator = verifyCarSource(tracked(), rootCid);
    const first = await generator.next();
    expect(first.done).toBe(false);
    expect(pulled).toBeLessThan(car.length);
    await generator.return(undefined);
  });

  it('resolves a file inside a verified directory', async () => {
    const fileBytes = new TextEncoder().encode('inside');
    const fileCid = computeCid(fileBytes, 0x55);
    const dirBytes = dagPbNode(unixfsFile(0), [{ cid: fileCid, name: 'note.txt', size: fileBytes.length }]);
    const dirCid = computeCid(dirBytes, 0x70);
    const car = buildCar(dirCid, [
      { cid: dirCid, data: dirBytes },
      { cid: fileCid, data: fileBytes },
    ]);
    const out = await collect(verifyCarSource(byteChunks(car), dirCid, 'note.txt'));
    expect(new TextDecoder().decode(out)).toBe('inside');
  });

  it('fetches CAR from a gateway with Accept header and aborts on tampering', async () => {
    const data = new TextEncoder().encode('trustless');
    const cid = computeCid(data, 0x55);
    const tamperedCar = buildCar(cid, [{ cid, data: new TextEncoder().encode('tampered') }]);
    let accept = '';
    let requestUrl = '';
    const server: Server = createServer((req, res) => {
      accept = String(req.headers.accept ?? '');
      requestUrl = req.url ?? '';
      res.writeHead(200, { 'content-type': 'application/vnd.ipld.car' });
      res.end(Buffer.from(tamperedCar));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const response = await fetchVerifiedFromGateway({
        gateway: `http://127.0.0.1:${port}/ipfs`,
        cid,
      });
      await expect(collect(response.chunks)).rejects.toBeInstanceOf(IpfsVerificationError);
      expect(accept).toBe('application/vnd.ipld.car');
      expect(requestUrl).toBe(`/ipfs/${cid}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('parses CIDv1 base32 and raw multihash bytes consistently', () => {
    const data = new TextEncoder().encode('x');
    const cid = computeCid(data, 0x55);
    const parsed = parseCidString(cid);
    expect(parsed.version).toBe(1);
    expect(parsed.codec).toBe(0x55);
    expect(parseCidBytes(parsed.bytes).cid.digest).toEqual(parsed.digest);
  });
});
