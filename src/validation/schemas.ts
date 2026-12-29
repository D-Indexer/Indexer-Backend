import { z } from 'zod';
import { StrKey, MuxedAccount } from '@stellar/stellar-base';
import { parseCid } from '../services/cid';

/**
 * Validates a Stellar address using the SDK's checksum-verified strkey decoder.
 * Accepts G... (Ed25519 public keys) and C... (contract addresses).
 * Also accepts M... (muxed accounts) and resolves them to their base G... account.
 * Returns the canonical G.../C... address.
 */
export const stellarAddressSchema = z.string().transform((val, ctx) => {
  // Muxed account: resolve to base G... address
  if (val.startsWith('M')) {
    try {
      const muxed = MuxedAccount.fromAddress(val, '0');
      return muxed.baseAccount().accountId();
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid Stellar address checksum' });
      return z.NEVER;
    }
  }
  if (StrKey.isValidEd25519PublicKey(val) || StrKey.isValidContract(val)) {
    return val;
  }
  // Distinguish bad checksum from bad format
  if (/^[GC][A-Z2-7]{55}$/.test(val)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid Stellar address checksum' });
  } else {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid Stellar address' });
  }
  return z.NEVER;
});

/**
 * Folder name rules derived from the Indexer-Contract naming constraints:
 * - 1–64 characters
 * - Lowercase letters, digits, hyphens and underscores only (contract compares case-insensitively; we normalise to lower)
 * - Must not start or end with a hyphen or underscore
 * - Reserved names: "admin", "contract", "system"
 */
export const FOLDER_NAME_MAX_LENGTH = 64;
/**
 * Linear-time folder-name check. Replaces the previous
 * `/^[a-z0-9][a-z0-9_-]*[a-z0-9]$|^[a-z0-9]$/` pattern, whose two overlapping
 * alternatives could backtrack super-linearly on long adversarial input.
 */
export function isValidFolderName(value: string): boolean {
  if (value.length === 0 || value.length > FOLDER_NAME_MAX_LENGTH) return false;
  const isEdge = (c: number) => (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39);
  const isInner = (c: number) => isEdge(c) || c === 0x2d || c === 0x5f;
  if (!isEdge(value.charCodeAt(0))) return false;
  if (!isEdge(value.charCodeAt(value.length - 1))) return false;
  for (let i = 1; i < value.length - 1; i++) {
    if (!isInner(value.charCodeAt(i))) return false;
  }
  return true;
}
/** @deprecated Prefer {@link isValidFolderName}; kept for callers that only need a predicate. */
export const FOLDER_NAME_REGEX = { test: (v: string) => isValidFolderName(v) } as RegExp;
export const FOLDER_NAME_RESERVED = new Set(['admin', 'contract', 'system']);

export const MAX_LOOKUP_ADDRESSES = 100;

/**
 * Body for the batch lookup endpoints: 1–100 addresses, de-duplicated. Invalid
 * entries are reported individually so clients can fix them in one round trip.
 */
export const addressLookupSchema = z.object({
  addresses: z
    .array(z.unknown(), { invalid_type_error: 'addresses must be an array' })
    .min(1, 'addresses must contain at least 1 address')
    .max(MAX_LOOKUP_ADDRESSES, `addresses must contain at most ${MAX_LOOKUP_ADDRESSES} addresses`)
    .superRefine((values, ctx) => {
      values.forEach((value, index) => {
        const parsed = stellarAddressSchema.safeParse(value);
        if (!parsed.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index],
            message: parsed.error.errors[0]?.message ?? 'Invalid Stellar address',
          });
        }
      });
    })
    .transform((values) => Array.from(new Set(values as string[]))),
});

export const folderNameSchema = z
  .string()
  .trim()
  .min(1, 'Folder name is required')
  .max(FOLDER_NAME_MAX_LENGTH, `Folder name must be at most ${FOLDER_NAME_MAX_LENGTH} characters`)
  .transform((v) => v.toLowerCase())
  .refine((v) => isValidFolderName(v), 'Folder name contains unsupported characters')
  .refine((v) => !FOLDER_NAME_RESERVED.has(v), 'Folder name is reserved');

/** Largest value representable by an unsigned 64-bit integer. */
export const U64_MAX = 18446744073709551615n;

/**
 * Branded unsigned 64-bit integer, carried as a decimal string so values above
 * `Number.MAX_SAFE_INTEGER` survive JSON serialisation losslessly.
 */
export const u64Schema = z
  .union([z.string(), z.number().int()])
  .transform((value, ctx) => {
    const raw = typeof value === 'number' ? String(value) : value.trim();
    if (!/^\d+$/.test(raw)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Must be an unsigned 64-bit integer' });
      return z.NEVER;
    }
    const parsed = BigInt(raw);
    if (parsed > U64_MAX) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Must be at most ${U64_MAX}` });
      return z.NEVER;
    }
    return parsed.toString() as U64;
  })
  .brand<'U64'>();

export type U64 = string & { readonly __brand: 'U64' };

/** Template ids are u64 on-chain; accepted as decimal string or number, emitted as a string. */
export const templateIdSchema = u64Schema;

/** `?minLedger=<n>` / `X-Min-Ledger`: read-your-writes guard, a non-negative ledger sequence. */
export const minLedgerSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, 'minLedger must be a non-negative integer')
  .transform(Number)
  .refine((n) => Number.isSafeInteger(n), 'minLedger is too large');

export const ALLOWED_UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export const uploadFileSchema = z.object({
  mimetype: z
    .string()
    .refine((t) => (ALLOWED_UPLOAD_TYPES as readonly string[]).includes(t), 'Unsupported file type'),
  size: z.number().max(MAX_UPLOAD_BYTES, 'File exceeds 10 MB limit'),
});

/**
 * `?atLedger=` value: a non-negative integer ledger sequence, or undefined when
 * the parameter is absent. Accepts a string (as it arrives in the query) or a number.
 */
export const atLedgerSchema = z
  .union([z.string(), z.number()], {
    errorMap: () => ({ message: 'atLedger must be a non-negative integer' }),
  })
  .refine((v) => typeof v === 'number' || /^\d+$/.test(v.trim()), 'atLedger must be a non-negative integer')
  .transform(Number)
  .refine((n) => Number.isSafeInteger(n) && n >= 0, 'atLedger must be a non-negative integer')
  .optional();

/** The query string of the endpoints that take `?atLedger=`. */
export const atLedgerQuerySchema = z.object({ atLedger: atLedgerSchema });

/** `?includeHistorical=true` on the by-CID portfolio lookup. */
export const byCidQuerySchema = z.object({
  includeHistorical: z
    .enum(['true', 'false'], { message: 'includeHistorical must be true or false' })
    .optional()
    .transform((v) => v === 'true'),
});

/** Contract event topics the indexer decodes (see src/indexer/decode.ts). */
export const EVENT_TOPICS = [
  'init',
  'adm_add',
  'adm_rm',
  'folder_cl',
  'tmpl_reg',
  'tmpl_set',
  'port_mint',
  'port_upd',
  'port_xfer',
] as const;

export const EVENT_STATUSES = ['applied', 'ignored', 'rejected', 'orphaned'] as const;

const ledgerSchema = z
  .string()
  .regex(/^\d+$/, 'Ledger must be a number')
  .transform(Number)
  .refine((n) => n <= 0xffffffff, 'Ledger must be at most 4294967295');

/** `cursor` is the opaque `nextCursor` from a previous page: `<ledger>:<id>`. */
export const eventCursorSchema = z
  .string()
  .regex(/^\d+:[^:]+$/, 'Invalid cursor')
  .transform((value) => {
    const [ledger = '', id = ''] = value.split(':');
    return { ledger: Number(ledger), id };
  });

export const eventListQuerySchema = z.object({
  topic: z.enum(EVENT_TOPICS, { message: 'Unsupported topic' }).optional(),
  owner: stellarAddressSchema.optional(),
  status: z.enum(EVENT_STATUSES, { message: 'Unsupported status' }).optional(),
  fromLedger: ledgerSchema.optional(),
  toLedger: ledgerSchema.optional(),
  limit: z
    .string()
    .regex(/^\d+$/, 'Limit must be a number')
    .transform(Number)
    .refine((n) => n >= 1 && n <= 100, 'Limit must be between 1 and 100')
    .optional(),
  cursor: eventCursorSchema.optional(),
});

export const eventIdSchema = z
  .string()
  .trim()
  .min(1, 'Event ID is required')
  .max(128, 'Event ID is too long');

// ---------------------------------------------------------------------------
// CID validation (CIDv0 + CIDv1); parsing lives in src/services/cid.ts
// ---------------------------------------------------------------------------

/**
 * CID schema: validates a CIDv0 or CIDv1 string and normalises it.
 * The parsed value exposes the canonical CIDv1 form and a digest-based key
 * so lookups match across CIDv0/CIDv1 representations of the same content.
 */
export const cidSchema = z
  .string()
  .trim()
  .min(1, 'CID is required')
  .max(128, 'CID is too long')
  .transform((value, ctx) => {
    const parsed = parseCid(value);
    if (!parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid CID (expected CIDv0 or CIDv1)',
      });
      return z.NEVER;
    }
    return {
      input: value,
      version: parsed.version,
      canonical: parsed.canonical,
      digestHex: parsed.digestHex,
    };
  });

// ---------------------------------------------------------------------------
// Keyset pagination (limit + cursor)
// ---------------------------------------------------------------------------

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

/**
 * Keyset pagination for version endpoints.
 * `cursor` is an opaque, URL-safe token (base64url of the last seen key).
 */
export const keysetPaginationSchema = z.object({
  limit: z
    .union([z.string(), z.number()])
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return DEFAULT_PAGE_LIMIT;
      return typeof v === 'number' ? v : Number(v.trim());
    })
    .refine((n) => Number.isInteger(n) && n >= 1, 'limit must be a positive integer')
    .refine((n) => n <= MAX_PAGE_LIMIT, `limit must be at most ${MAX_PAGE_LIMIT}`),
  cursor: z
    .string()
    .trim()
    .max(512, 'cursor is too long')
    .optional()
    .transform((v) => (v === undefined || v === '' ? undefined : v))
    .refine((v) => v === undefined || /^[A-Za-z0-9_-]+$/.test(v), 'cursor must be a valid pagination token'),
});

export type KeysetPagination = z.infer<typeof keysetPaginationSchema>;

/** Encode a keyset cursor from its component parts. */
export function encodeCursor(parts: Array<string | number>): string {
  return Buffer.from(JSON.stringify(parts), 'utf8').toString('base64url');
}

/** Decode a keyset cursor; returns null when malformed. */
export function decodeCursor(cursor: string): Array<string | number> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed)) return null;
    if (!parsed.every((p) => typeof p === 'string' || typeof p === 'number')) return null;
    return parsed as Array<string | number>;
  } catch {
    return null;
  }
}
