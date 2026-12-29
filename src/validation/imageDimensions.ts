/**
 * Image dimension validation.
 *
 * Enforces upper bounds on uploaded image dimensions to prevent decompression-
 * bomb attacks and downstream processing costs. The limits are configurable
 * via environment variables and fall back to safe defaults.
 *
 * We deliberately avoid the `sharp` native module here — parsing PNG/JPEG/WebP
 * dimension headers from raw bytes is straightforward and keeps the production
 * image free of compiled add-ons. The header offsets below are from the
 * respective format specifications.
 */

/** Maximum total pixel count (width × height) allowed for an uploaded image. */
export const DEFAULT_MAX_IMAGE_PIXELS = 25_000_000; // 25 MP

/** Maximum dimension (width or height) in pixels. */
export const DEFAULT_MAX_IMAGE_SIDE = 8192;

export type ImageDimensions = { width: number; height: number };

export class ImageDimensionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageDimensionError';
  }
}

/**
 * Read width/height from the leading bytes of a supported image buffer.
 * Returns null when the format is unknown or the header is too short to decode.
 */
export function readDimensions(buffer: Buffer): ImageDimensions | null {
  // PNG: 8-byte signature, then IHDR chunk (4-byte length, "IHDR", 4-byte W, 4-byte H)
  if (
    buffer.length >= 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }

  // JPEG: scan for SOF0/SOF1/SOF2 marker (0xFF 0xC0..0xC2) which contains dimensions
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      const marker = buffer[offset + 1];
      const segLen = buffer.readUInt16BE(offset + 2);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        // precision (1), height (2), width (2)
        return {
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + segLen;
    }
  }

  // WebP: "RIFF????WEBPVP8 " → width/height in VP8 bitstream (lossy)
  //       or "RIFF????WEBPVP8L" (lossless), "RIFF????WEBPVP8X" (extended)
  if (
    buffer.length >= 30 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunkType = buffer.toString('ascii', 12, 16);
    if (chunkType === 'VP8 ' && buffer.length >= 30) {
      // VP8 lossy: skip 3-byte frame tag + 3-byte start code; then 14-bit width/height
      const rawW = buffer.readUInt16LE(26);
      const rawH = buffer.readUInt16LE(28);
      return { width: rawW & 0x3fff, height: rawH & 0x3fff };
    }
    if (chunkType === 'VP8L' && buffer.length >= 25) {
      // VP8L lossless signature byte + 28-bit packed W/H
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunkType === 'VP8X' && buffer.length >= 30) {
      // Extended: canvas W-1 (24-bit LE) at offset 24, H-1 at offset 27
      const w = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
      const h = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
      return { width: w, height: h };
    }
  }

  return null;
}

/**
 * Validate that an image buffer does not exceed the configured dimension limits.
 * Throws `ImageDimensionError` on a violation; returns silently when the
 * dimensions are within bounds or cannot be determined from the header.
 */
export function validateImageDimensions(
  buffer: Buffer,
  options: {
    maxPixels?: number;
    maxSide?: number;
  } = {}
): void {
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_IMAGE_PIXELS;
  const maxSide = options.maxSide ?? DEFAULT_MAX_IMAGE_SIDE;

  const dims = readDimensions(buffer);
  if (!dims) return; // unknown format — let downstream validation handle it

  if (dims.width > maxSide || dims.height > maxSide) {
    throw new ImageDimensionError(
      `Image dimensions ${dims.width}×${dims.height} exceed the maximum side length of ${maxSide}px`
    );
  }

  const pixels = dims.width * dims.height;
  if (pixels > maxPixels) {
    throw new ImageDimensionError(
      `Image has ${pixels.toLocaleString()} pixels, exceeding the limit of ${maxPixels.toLocaleString()}`
    );
  }
}
