import { z } from 'zod';
import { compileSerializer } from '../http/serialize';

/**
 * Accepts Date objects (from services/DB) as well as ISO 8601 strings (when validating parsed JSON).
 */
export const isoTimestampSchema = z.union([z.date(), z.string()]);

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

export const moderationInfoResponseSchema = z.object({
  hidden: z.boolean(),
  state: z.string().optional(),
});

export const folderResponseSchema = z.object({
  owner: z.string(),
  name: z.string(),
  templateId: z.number().nullable(),
  claimedAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  moderation: moderationInfoResponseSchema.optional(),
});

export const folderPageResponseSchema = z.object({
  items: z.array(folderResponseSchema),
  nextCursor: z.string().nullable(),
});

export type FolderResponse = z.input<typeof folderResponseSchema>;
export type FolderPageResponse = z.input<typeof folderPageResponseSchema>;

export const serializeFolder = compileSerializer(folderResponseSchema);
export const serializeFolderPage = compileSerializer(folderPageResponseSchema);

// ---------------------------------------------------------------------------
// Portfolios
// ---------------------------------------------------------------------------

export const portfolioResponseSchema = z.object({
  tokenId: z.number(),
  owner: z.string(),
  templateId: z.number(),
  ipfsCid: z.string().nullable(),
  ipfsCidRaw: z.string().nullable(),
  cidValid: z.boolean(),
  mintedAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
  fromLedger: z.number().optional(),
  toLedger: z.number().nullable().optional(),
});

export type PortfolioResponse = z.input<typeof portfolioResponseSchema>;

export const serializePortfolio = compileSerializer(portfolioResponseSchema);

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export const templateResponseSchema = z.object({
  id: z.number(),
  metadataUri: z.string(),
  creator: z.string().nullable(),
  registeredAt: isoTimestampSchema,
});

export const templateListResponseSchema = z.array(templateResponseSchema);

export type TemplateResponse = z.input<typeof templateResponseSchema>;
export type TemplateListResponse = z.input<typeof templateListResponseSchema>;

export const serializeTemplate = compileSerializer(templateResponseSchema);
export const serializeTemplateList = compileSerializer(templateListResponseSchema);

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const eventStatusResponseSchema = z.enum(['applied', 'ignored', 'rejected']);

/**
 * Public event response schema. Intentionally omits raw XDR columns
 * (`topicXdr`, `valueXdr`) and internal indexer metadata so they are never leaked.
 */
export const eventResponseSchema = z.object({
  id: z.string(),
  ledger: z.number(),
  ledgerClosedAt: isoTimestampSchema,
  txHash: z.string(),
  contractId: z.string(),
  topic: z.string(),
  data: z.record(z.unknown()).nullable(),
  status: eventStatusResponseSchema,
  error: z.string().nullable(),
  indexedAt: isoTimestampSchema,
});

export const eventPageResponseSchema = z.object({
  events: z.array(eventResponseSchema),
  nextCursor: z.string().nullable(),
});

export type EventResponse = z.input<typeof eventResponseSchema>;
export type EventPageResponse = z.input<typeof eventPageResponseSchema>;

export const serializeEvent = compileSerializer(eventResponseSchema);
export const serializeEventPage = compileSerializer(eventPageResponseSchema);
