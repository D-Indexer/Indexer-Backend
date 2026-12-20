/**
 * Filename sanitisation.
 *
 * Client-supplied filenames must be normalised before they reach storage or
 * logs: strip path separators, control characters, and null bytes; apply
 * Unicode NFC normalisation; and enforce a byte-length cap so the name fits
 * in every common filesystem.
 */

/** Maximum length in UTF-8 bytes for a sanitised filename. */
export const MAX_FILENAME_BYTES = 255;

/**
 * Sanitise a client-supplied filename.
 *
 * Steps applied in order:
 * 1. Unicode NFC normalisation.
 * 2. Strip path separators (`/`, `\`, `:`) and null bytes.
 * 3. Strip ASCII control characters (U+0000–U+001F, U+007F).
 * 4. Trim leading/trailing whitespace and dots.
 * 5. Truncate to `MAX_FILENAME_BYTES` bytes while keeping valid UTF-8.
 * 6. Fall back to `"upload"` when the result is empty.
 */
export function sanitizeFilename(raw: string): string {
  // 1. NFC normalisation
  let name = raw.normalize('NFC');

  // 2. Strip path separators and null bytes
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[/\\:\x00]/g, '');

  // 3. Strip ASCII control characters
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\x00-\x1f\x7f]/g, '');

  // 4. Trim surrounding whitespace and dots
  name = name
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();

  // 5. Truncate to MAX_FILENAME_BYTES bytes, keeping valid UTF-8
  const encoder = new TextEncoder();
  const bytes = encoder.encode(name);
  if (bytes.length > MAX_FILENAME_BYTES) {
    // Slice at byte boundary and decode back; TextDecoder drops partial chars
    const truncated = bytes.slice(0, MAX_FILENAME_BYTES);
    name = new TextDecoder('utf-8', { fatal: false })
      .decode(truncated)
      .replace(/\uFFFD+$/, '')
      .trim();
  }

  // 6. Fallback
  return name || 'upload';
}
