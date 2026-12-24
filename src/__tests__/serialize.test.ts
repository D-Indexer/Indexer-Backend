import type { Response } from 'express';
import { z } from 'zod';
import { compileSerializer, sendSerialized } from '../http/serialize';
import {
  eventPageResponseSchema,
  eventResponseSchema,
  folderPageResponseSchema,
  folderResponseSchema,
  portfolioResponseSchema,
  serializeEvent,
  serializeEventPage,
  serializeFolder,
  serializeFolderPage,
  serializePortfolio,
  serializeTemplate,
  serializeTemplateList,
  templateListResponseSchema,
  templateResponseSchema,
} from '../validation/responseSchemas';

describe('compileSerializer & response schemas', () => {
  describe('leak prevention & schema validation', () => {
    it('strips undeclared internal columns from Folder responses and validates against folderResponseSchema', () => {
      const now = new Date('2026-02-01T10:00:00.000Z');
      const rawFolder = {
        owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        name: 'alice',
        templateId: 42,
        claimedAt: now,
        updatedAt: now,
        // Undeclared internal columns that must never leak
        last_event_id: '00001234-0000000001',
        moderation_updated_at: '2026-02-01T09:00:00.000Z',
        moderation_reason: 'internal-review',
        raw_xdr: 'AAAAAgAAAAA=',
      };

      const json = serializeFolder(rawFolder);
      const parsed = JSON.parse(json) as Record<string, unknown>;

      expect(parsed).toEqual({
        owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        name: 'alice',
        templateId: 42,
        claimedAt: '2026-02-01T10:00:00.000Z',
        updatedAt: '2026-02-01T10:00:00.000Z',
      });
      expect(parsed).not.toHaveProperty('last_event_id');
      expect(parsed).not.toHaveProperty('moderation_updated_at');
      expect(parsed).not.toHaveProperty('moderation_reason');
      expect(parsed).not.toHaveProperty('raw_xdr');
      expect(folderResponseSchema.safeParse(parsed).success).toBe(true);
    });

    it('strips undeclared fields across FolderPage items and validates against folderPageResponseSchema', () => {
      const now = new Date('2026-02-01T10:00:00.000Z');
      const rawPage = {
        items: [
          {
            owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            name: 'folder-1',
            templateId: null,
            claimedAt: now,
            updatedAt: now,
            last_event_id: 'evt-1',
          },
        ],
        nextCursor: 'cursor-abc',
        internalTotalCount: 999,
      };

      const json = serializeFolderPage(rawPage);
      const parsed = JSON.parse(json) as Record<string, unknown>;

      expect(parsed).toEqual({
        items: [
          {
            owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
            name: 'folder-1',
            templateId: null,
            claimedAt: '2026-02-01T10:00:00.000Z',
            updatedAt: '2026-02-01T10:00:00.000Z',
          },
        ],
        nextCursor: 'cursor-abc',
      });
      expect(parsed).not.toHaveProperty('internalTotalCount');
      expect(folderPageResponseSchema.safeParse(parsed).success).toBe(true);
    });

    it('strips undeclared internal columns from Portfolio responses and validates against portfolioResponseSchema', () => {
      const now = new Date('2026-02-01T10:00:00.000Z');
      const rawPortfolio = {
        tokenId: 7,
        owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        templateId: 3,
        ipfsCid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        ipfsCidRaw: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        cidValid: true,
        mintedAt: now,
        updatedAt: now,
        last_event_id: 'evt-99',
        moderation_timestamp: now.toISOString(),
        raw_xdr: 'AAAAAQAAAA==',
      };

      const json = serializePortfolio(rawPortfolio);
      const parsed = JSON.parse(json) as Record<string, unknown>;

      expect(parsed).toEqual({
        tokenId: 7,
        owner: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        templateId: 3,
        ipfsCid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        ipfsCidRaw: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        cidValid: true,
        mintedAt: '2026-02-01T10:00:00.000Z',
        updatedAt: '2026-02-01T10:00:00.000Z',
      });
      expect(parsed).not.toHaveProperty('last_event_id');
      expect(parsed).not.toHaveProperty('moderation_timestamp');
      expect(parsed).not.toHaveProperty('raw_xdr');
      expect(portfolioResponseSchema.safeParse(parsed).success).toBe(true);
    });

    it('strips undeclared internal columns from Template and TemplateList responses', () => {
      const now = new Date('2026-02-01T10:00:00.000Z');
      const rawTemplate = {
        id: 1,
        metadataUri: 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        creator: null,
        registeredAt: now,
        last_event_id: 'evt-tmpl-1',
        internal_audit_flag: true,
      };

      const singleParsed = JSON.parse(serializeTemplate(rawTemplate)) as Record<string, unknown>;
      expect(singleParsed).toEqual({
        id: 1,
        metadataUri: 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
        creator: null,
        registeredAt: '2026-02-01T10:00:00.000Z',
      });
      expect(templateResponseSchema.safeParse(singleParsed).success).toBe(true);

      const listParsed = JSON.parse(serializeTemplateList([rawTemplate])) as unknown[];
      expect(listParsed).toHaveLength(1);
      expect(templateListResponseSchema.safeParse(listParsed).success).toBe(true);
    });

    it('strips raw XDR (topicXdr, valueXdr) and internal columns from Event and EventPage responses', () => {
      const now = new Date('2026-02-01T10:00:00.000Z');
      const rawEvent = {
        id: '00000100-0000000001',
        ledger: 100,
        ledgerClosedAt: now,
        txHash: 'abc123',
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        topic: 'folder_cl',
        topicXdr: ['AAAAAQ=='],
        valueXdr: 'AAAAAg==',
        data: { owner: 'GAAA', name: 'alice' },
        status: 'applied' as const,
        error: null,
        indexedAt: now,
        last_event_id: 'internal-cursor',
      };

      const parsedEvent = JSON.parse(serializeEvent(rawEvent)) as Record<string, unknown>;
      expect(parsedEvent).toEqual({
        id: '00000100-0000000001',
        ledger: 100,
        ledgerClosedAt: '2026-02-01T10:00:00.000Z',
        txHash: 'abc123',
        contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        topic: 'folder_cl',
        data: { owner: 'GAAA', name: 'alice' },
        status: 'applied',
        error: null,
        indexedAt: '2026-02-01T10:00:00.000Z',
      });
      expect(parsedEvent).not.toHaveProperty('topicXdr');
      expect(parsedEvent).not.toHaveProperty('valueXdr');
      expect(parsedEvent).not.toHaveProperty('last_event_id');
      expect(eventResponseSchema.safeParse(parsedEvent).success).toBe(true);

      const parsedPage = JSON.parse(
        serializeEventPage({ events: [rawEvent], nextCursor: '100:00000100-0000000001' })
      ) as Record<string, unknown>;
      expect(eventPageResponseSchema.safeParse(parsedPage).success).toBe(true);
    });
  });

  describe('compileSerializer edge cases', () => {
    it('omits undefined optional fields and preserves explicit nested objects', () => {
      const schema = z.object({
        a: z.string(),
        b: z.number().optional(),
        c: z.boolean().optional(),
      });
      const serialize = compileSerializer(schema);

      expect(JSON.parse(serialize({ a: 'hello' }))).toEqual({ a: 'hello' });
      expect(JSON.parse(serialize({ a: 'hello', b: 0, c: false }))).toEqual({
        a: 'hello',
        b: 0,
        c: false,
      });
    });

    it('escapes special JSON characters in strings', () => {
      const schema = z.object({ text: z.string() });
      const serialize = compileSerializer(schema);
      const input = { text: 'line1\n"quoted"\t\\backslash\\' };

      expect(JSON.parse(serialize(input))).toEqual(input);
    });
  });

  describe('sendSerialized', () => {
    it('sets status code, application/json content-type, and sends compiled JSON string', () => {
      const status = jest.fn().mockReturnThis();
      const setHeader = jest.fn().mockReturnThis();
      const send = jest.fn().mockReturnThis();
      const res = { status, setHeader, send } as unknown as Response;

      const schema = z.object({ id: z.number(), name: z.string() });
      const serialize = compileSerializer(schema);

      sendSerialized(res, serialize, { id: 1, name: 'test', secret: 'leaked' } as never, 201);

      expect(status).toHaveBeenCalledWith(201);
      expect(setHeader).toHaveBeenCalledWith('Content-Type', 'application/json; charset=utf-8');
      expect(send).toHaveBeenCalledWith('{"id":1,"name":"test"}');
    });
  });
});
