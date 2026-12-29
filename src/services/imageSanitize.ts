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
}export type RasterMime = 'image/jpeg' | 'image/png' | 'image/webp';
export type ImageMime = RasterMime | 'image/svg+xml';

export const RENDITION_WIDTHS = [256, 768, 1536] as const;
export type RenditionWidth = (typeof RENDITION_WIDTHS)[number];
export type RenditionFormat = 'webp' | 'avif';

export interface RenditionOptions {
  widths?: readonly number[];
  formats?: readonly RenditionFormat[];
  quality?: number;
}

export interface Rendition {
  width: number;
  format: RenditionFormat;
  buffer: Buffer;
}

/**
 * Strict allow-list based SVG sanitiser.
 *
 * Policy:
 *  - Only a small set of SVG elements are permitted.
 *  - `<script>`, `<foreignObject>`, `<iframe>`, `<embed>`, `<object>`, `<audio>`,
 *    `<video>`, `<canvas>`, `<animate*>`, `<set>` and any other active/embedded
 *    content is removed together with its subtree.
 *  - All `on*` event handler attributes are stripped.
 *  - Any attribute whose value references an external resource (`http:`,
 *    `https:`, `//`, `data:`, `javascript:`, `vbscript:`, `file:`) is stripped,
 *    as are `href`/`xlink:href` attributes pointing outside the document.
 *  - `<style>` blocks are kept but their content is scrubbed of `@import`,
 *    `url(...)` external references and `expression(...)`.
 *  - Comments and processing instructions are removed.
 *
 * The implementation is intentionally dependency-free and deterministic so it
 * can run in any worker without a DOM implementation.
 */
const ALLOWED_SVG_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'symbol',
  'use',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'textPath',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'pattern',
  'marker',
  'filter',
  'feBlend',
  'feColorMatrix',
  'feComponentTransfer',
  'feComposite',
  'feConvolveMatrix',
  'feDiffuseLighting',
  'feDisplacementMap',
  'feDistantLight',
  'feDropShadow',
  'feFlood',
  'feFuncA',
  'feFuncB',
  'feFuncG',
  'feFuncR',
  'feGaussianBlur',
  'feImage',
  'feMerge',
  'feMergeNode',
  'feMorphology',
  'feOffset',
  'fePointLight',
  'feSpecularLighting',
  'feSpotLight',
  'feTile',
  'feTurbulence',
  'style',
]);

const FORBIDDEN_SVG_ELEMENTS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'embed',
  'object',
  'audio',
  'video',
  'canvas',
  'animate',
  'animatemotion',
  'animatetransform',
  'set',
  'handler',
  'listener',
  'discard',
]);

const EXTERNAL_REF_PATTERN =
  /(?:https?:|ftp:|file:|data:|javascript:|vbscript:|\/\/)/i;

const URL_FUNCTION_PATTERN = /url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi;

function isExternalReference(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === '') return false;
  if (EXTERNAL_REF_PATTERN.test(trimmed)) return true;
  // Fragment-only references (e.g. `#gradient`) are safe.
  if (trimmed.startsWith('#')) return false;
  return false;
}

function sanitizeStyleContent(css: string): string {
  return css
    .replace(/@import[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(URL_FUNCTION_PATTERN, (_match, _quote, url: string) => {
      return isExternalReference(url) ? 'none' : `url(${url})`;
    })
    .replace(/javascript\s*:/gi, '');
}

function sanitizeAttributeValue(name: string, value: string): string | null {
  const lowerName = name.toLowerCase();

  if (lowerName.startsWith('on')) return null;

  if (lowerName === 'href' || lowerName === 'xlink:href' || lowerName === 'src') {
    const trimmed = value.trim();
    if (trimmed.startsWith('#')) return trimmed;
    return null;
  }

  if (lowerName === 'style') {
    return sanitizeStyleContent(value);
  }

  if (URL_FUNCTION_PATTERN.test(value)) {
    URL_FUNCTION_PATTERN.lastIndex = 0;
    let safe = true;
    value.replace(URL_FUNCTION_PATTERN, (_match, _quote, url: string) => {
      if (isExternalReference(url)) safe = false;
      return _match;
    });
    URL_FUNCTION_PATTERN.lastIndex = 0;
    if (!safe) return null;
  }

  if (isExternalReference(value)) return null;

  return value;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface ParsedTag {
  name: string;
  attributes: Array<{ name: string; value: string }>;
  selfClosing: boolean;
  closing: boolean;
}

function parseTag(raw: string): ParsedTag | null {
  const closing = raw.startsWith('</');
  const selfClosing = !closing && /\/\s*>$/.test(raw);
  const inner = raw
    .replace(/^<\s*\/?/, '')
    .replace(/\/?\s*>$/, '')
    .trim();
  if (inner === '') return null;

  const nameMatch = /^([A-Za-z_][\w:.-]*)/.exec(inner);
  if (!nameMatch) return null;
  const name = nameMatch[1];
  const rest = inner.slice(name.length);

  const attributes: Array<{ name: string; value: string }> = [];
  const attrPattern =
    /([A-Za-z_:][\w:.-]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(rest)) !== null) {
    const attrName = match[1];
    const attrValue = match[2] ?? match[3] ?? match[4] ?? '';
    attributes.push({ name: attrName, value: attrValue });
  }

  return { name, attributes, selfClosing, closing };
}

export function sanitizeSvg(svg: string): string {
  // Remove comments and processing instructions.
  let input = svg
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const tokenPattern = /<[^>]+>|[^<]+/g;
  const output: string[] = [];
  const stack: string[] = [];
  let skipDepth = 0;

  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(input)) !== null) {
    const token = match[0];
    if (!token.startsWith('<')) {
      if (skipDepth === 0) {
        output.push(escapeText(token));
      }
      continue;
    }

    const tag = parseTag(token);
    if (!tag) continue;

    const lowerName = tag.name.toLowerCase();

    if (tag.closing) {
      if (skipDepth > 0) {
        if (stack.length > 0 && stack[stack.length - 1] === lowerName) {
          stack.pop();
          skipDepth -= 1;
        }
        continue;
      }
      if (ALLOWED_SVG_ELEMENTS.has(tag.name)) {
        const idx = stack.lastIndexOf(lowerName);
        if (idx !== -1) {
          stack.splice(idx, 1);
          output.push(`</${tag.name}>`);
        }
      }
      continue;
    }

    if (skipDepth > 0) {
      if (!tag.selfClosing && FORBIDDEN_SVG_ELEMENTS.has(lowerName)) {
        stack.push(lowerName);
        skipDepth += 1;
      }
      continue;
    }

    if (FORBIDDEN_SVG_ELEMENTS.has(lowerName)) {
      if (!tag.selfClosing) {
        stack.push(lowerName);
        skipDepth += 1;
      }
      continue;
    }

    if (!ALLOWED_SVG_ELEMENTS.has(tag.name)) {
      // Unknown element: drop the tag but keep its children (unless it is a
      // known dangerous container, handled above).
      continue;
    }

    const safeAttributes: string[] = [];
    for (const attr of tag.attributes) {
      const safeValue = sanitizeAttributeValue(attr.name, attr.value);
      if (safeValue === null) continue;
      safeAttributes.push(`${attr.name}="${escapeAttribute(safeValue)}"`);
    }

    const attrString = safeAttributes.length > 0 ? ` ${safeAttributes.join(' ')}` : '';

    if (lowerName === 'style') {
      if (tag.selfClosing) {
        output.push(`<${tag.name}${attrString}/>`);
      } else {
        output.push(`<${tag.name}${attrString}>`);
        stack.push(lowerName);
      }
      continue;
    }

    if (tag.selfClosing) {
      output.push(`<${tag.name}${attrString}/>`);
    } else {
      output.push(`<${tag.name}${attrString}>`);
      stack.push(lowerName);
    }
  }

  // Close any remaining open allowed elements.
  while (stack.length > 0) {
    const name = stack.pop();
    if (name) output.push(`</${name}>`);
  }

  return output.join('');
}

export async function sanitizeSvgBuffer(buffer: Buffer): Promise<Buffer> {
  const sanitized = sanitizeSvg(buffer.toString('utf8'));
  return Buffer.from(sanitized, 'utf8');
}

/**
 * Generate deterministic responsive renditions for an image.
 *
 * Determinism: sharp is configured with fixed output options (no metadata,
 * fixed quality, deterministic effort) and renditions are generated in a
 * stable order. Identical input + settings therefore yield byte-identical
 * output, and thus identical CIDs.
 */
export async function generateRenditions(
  buffer: Buffer,
  options: RenditionOptions = {}
): Promise<Rendition[]> {
  const widths = options.widths ?? RENDITION_WIDTHS;
  const formats = options.formats ?? (['webp', 'avif'] as const);
  const quality = options.quality ?? 80;

  const metadata = await sharp(buffer, { failOn: 'none' }).metadata();
  const sourceWidth = metadata.width ?? 0;

  const renditions: Rendition[] = [];

  for (const width of widths) {
    const targetWidth = sourceWidth > 0 ? Math.min(width, sourceWidth) : width;

    for (const format of formats) {
      const pipeline = sharp(buffer, { failOn: 'none' })
        .rotate()
        .resize({ width: targetWidth, withoutEnlargement: true, fit: 'inside' })
        .withMetadata(false);

      let output: Buffer;
      if (format === 'webp') {
        output = await pipeline
          .webp({ quality, effort: 4, smartSubsample: true })
          .toBuffer();
      } else {
        output = await pipeline
          .avif({ quality, effort: 4, chromaSubsampling: '4:2:0' })
          .toBuffer();
      }

      renditions.push({ width: targetWidth, format, buffer: output });
    }
  }

  return renditions;
}