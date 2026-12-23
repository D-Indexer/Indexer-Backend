/** Plain ASCII names only: no separators, control characters or bidi overrides. */
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Client-supplied filename as it may be sent to Kubo. Anything unusual is
 * replaced (`upload` + `extension`) rather than repaired.
 */
export function sanitiseFilename(name: string, extension = ''): string {
  return SAFE_FILENAME.test(name) && !name.includes('..') ? name : `upload${extension}`;
}
