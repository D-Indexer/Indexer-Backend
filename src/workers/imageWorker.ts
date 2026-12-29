import { parentPort, workerData } from 'worker_threads';
import sharp from 'sharp';

interface ImageWorkerData {
  buffer: Uint8Array;
  mime: 'image/jpeg' | 'image/png' | 'image/webp';
  keepMetadata: boolean;
}

// Bound libvips' native thread pool and refuse absurd pixel counts so a
// decompression bomb cannot exhaust memory inside the worker.
sharp.concurrency(1);
sharp.cache(false);

const MAX_INPUT_PIXELS = 50_000_000;

const data = workerData as ImageWorkerData;
const buffer = Buffer.from(data.buffer.buffer, data.buffer.byteOffset, data.buffer.byteLength);

async function run(): Promise<Uint8Array> {
  if (data.keepMetadata) return new Uint8Array(buffer);

  const image = sharp(buffer, { failOn: 'none', limitInputPixels: MAX_INPUT_PIXELS }).keepIccProfile();
  let out: Buffer;
  switch (data.mime) {
    case 'image/jpeg':
      out = await image.jpeg().toBuffer();
      break;
    case 'image/png':
      out = await image.png().toBuffer();
      break;
    case 'image/webp':
      out = await image.webp().toBuffer();
      break;
  }
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

run()
  .then((result) => parentPort?.postMessage({ ok: true, data: result }))
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    parentPort?.postMessage({ ok: false, message });
  });
