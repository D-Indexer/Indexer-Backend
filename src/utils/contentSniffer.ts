/**
 * Content-type sniffing from raw bytes.
 *
 * Re-exports `sniffContentType` from `../validation/fileType` as the canonical
 * import path for modules that only need byte-level MIME detection without
 * pulling in validation schemas.
 */

export { sniffContentType } from '../validation/fileType';
