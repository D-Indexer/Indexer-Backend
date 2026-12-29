import sharp from 'sharp';

export type SanitizableMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export async function sanitizeImage(
  buffer: Buffer,
  mime: SanitizableMimeType,
  keepMetadata = false
): Promise<Buffer> {
  if (keepMetadata) return buffer;

  const image = sharp(buffer, { failOn: 'none' }).keepIccProfile();
  switch (mime) {
    case 'image/jpeg':
      return image.jpeg().toBuffer();
    case 'image/png':
      return image.png().toBuffer();
    case 'image/webp':
      return image.webp().toBuffer();
  }
}

/**
 * Default maximum Hamming distance for considering two perceptual hashes a match.
 */
export const DEFAULT_HAMMING_THRESHOLD = 6;

/**
 * Compute a 64-bit difference hash (dHash) for an image buffer.
 *
 * The image is resized to 9x8 grayscale and each pixel is compared to its
 * right-hand neighbour, producing 8 rows of 8 bits = 64 bits. The result is
 * returned as a 16-character lowercase hex string (most significant bit first).
 *
 * The hash is computed from the raw pixel data, so re-encoding at a different
 * quality or resizing to a different resolution yields a stable hash.
 */
export async function computePerceptualHash(buffer: Buffer): Promise<string> {
  const width = 9;
  const height = 8;

  const { data } = await sharp(buffer, { failOn: 'none' })
    .resize(width, height, { fit: 'fill' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let hash = 0n;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width - 1; x++) {
      const left = data[y * width + x];
      const right = data[y * width + x + 1];
      hash = (hash << 1n) | (left > right ? 1n : 0n);
    }
  }

  return hash.toString(16).padStart(16, '0');
}

/**
 * Compute the Hamming distance between two 64-bit perceptual hashes.
 * Accepts hex strings (as produced by computePerceptualHash) or bigints.
 */
export function hammingDistance(a: string | bigint, b: string | bigint): number {
  const x = typeof a === 'bigint' ? a : BigInt(`0x${a}`);
  const y = typeof b === 'bigint' ? b : BigInt(`0x${b}`);
  let diff = x ^ y;
  let distance = 0;
  while (diff !== 0n) {
    distance += Number(diff & 1n);
    diff >>= 1n;
  }
  return distance;
}

/**
 * Returns true if two perceptual hashes are within the given Hamming distance
 * threshold (defaults to DEFAULT_HAMMING_THRESHOLD).
 */
export function isPerceptualMatch(
  a: string | bigint,
  b: string | bigint,
  threshold: number = DEFAULT_HAMMING_THRESHOLD
): boolean {
  return hammingDistance(a, b) <= threshold;
}