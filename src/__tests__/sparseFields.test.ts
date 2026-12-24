import {
  parseSparseFields,
  projectCollection,
  projectFields,
  RESOURCE_FIELD_SPECS,
} from '../http/sparseFields';
import { collectionEtag, resourceEtag } from '../middleware/conditionalGet';
import { expandFolders } from '../services/folder';
import { expandPortfolios } from '../services/portfolio';
import { expandTemplates } from '../services/template';
import { HttpError } from '../http/errors';
import type { Folder, Portfolio, Template } from '../types';

const OWNER_A = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const OWNER_B = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const OWNER_C = 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

describe('sparseFields (#361)', () => {
  describe('parseSparseFields', () => {
    it('returns null fields and empty include when query params are omitted', () => {
      const parsed = parseSparseFields('folder', {});
      expect(parsed.fields).toBeNull();
      expect(parsed.include).toEqual([]);
      expect(parsed.cacheKey).toBe('fields=*;include=none');
    });

    it('deduplicates and sorts valid fields and includes for canonical cache keys', () => {
      const a = parseSparseFields('folder', { fields: 'name,owner,name', include: 'portfolio,template' });
      const b = parseSparseFields('folder', { fields: 'owner,name', include: 'template,portfolio' });
      expect(a.fields).toEqual(['name', 'owner']);
      expect(a.include).toEqual(['portfolio', 'template']);
      expect(a.cacheKey).toBe(b.cacheKey);
    });

    it('rejects unknown fields with 400 and includes the allowed field list', () => {
      let caught: unknown;
      try {
        parseSparseFields('folder', { fields: 'owner,secretField' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.statusCode).toBe(400);
      expect(httpErr.message).toContain('secretField');
      expect(httpErr.details).toMatchObject({
        resource: 'folder',
        unknownFields: ['secretField'],
        allowedFields: [...RESOURCE_FIELD_SPECS.folder.fields],
      });
    });

    it('rejects unknown includes with 400 and includes the allowed include list', () => {
      let caught: unknown;
      try {
        parseSparseFields('portfolio', { include: 'unknownRel' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.statusCode).toBe(400);
      expect(httpErr.details).toMatchObject({
        resource: 'portfolio',
        unknownInclude: 'unknownRel',
        allowedIncludes: [...RESOURCE_FIELD_SPECS.portfolio.includes],
      });
    });

    it('enforces max depth 1 for include=', () => {
      let caught: unknown;
      try {
        parseSparseFields('folder', { include: 'template.folders' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.statusCode).toBe(400);
      expect(httpErr.message).toContain('maximum include depth is 1');
    });
  });

  describe('projectFields & projectCollection', () => {
    it('projects requested fields while preserving expanded relations', () => {
      const record = {
        owner: OWNER_A,
        name: 'alice',
        templateId: 1,
        claimedAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
        template: { id: 1, metadataUri: 'ipfs://tmpl1' },
      };

      const projected = projectFields(record, ['owner', 'name'], ['template']);
      expect(projected).toEqual({
        owner: OWNER_A,
        name: 'alice',
        template: { id: 1, metadataUri: 'ipfs://tmpl1' },
      });
    });

    it('projects collections consistently', () => {
      const items = [
        { id: 1, metadataUri: 'ipfs://1', creator: OWNER_A, registeredAt: new Date() },
        { id: 2, metadataUri: 'ipfs://2', creator: OWNER_B, registeredAt: new Date() },
      ];
      expect(projectCollection(items, ['id'])).toEqual([{ id: 1 }, { id: 2 }]);
    });
  });

  describe('ETag / cache key integration', () => {
    it('produces distinct ETags when fields or include change', () => {
      const marker = new Date('2026-01-01T00:00:00.000Z');
      const full = parseSparseFields('folder', {});
      const sparse = parseSparseFields('folder', { fields: 'owner,name' });
      const withInclude = parseSparseFields('folder', { fields: 'owner,name', include: 'template' });

      const etagFull = resourceEtag(marker, full.cacheKey);
      const etagSparse = resourceEtag(marker, sparse.cacheKey);
      const etagInclude = resourceEtag(marker, withInclude.cacheKey);

      expect(etagFull).not.toBe(etagSparse);
      expect(etagSparse).not.toBe(etagInclude);
      expect(etagFull).not.toBe(etagInclude);

      const colA = collectionEtag([{ marker }], sparse.cacheKey);
      const colB = collectionEtag([{ marker }], withInclude.cacheKey);
      expect(colA).not.toBe(colB);
    });
  });

  describe('batched relation expansion (no N+1 queries)', () => {
    it('expands N folders with template & portfolio in exactly 2 batched ANY($1) queries', async () => {
      const folders: Folder[] = [
        { owner: OWNER_A, name: 'a', templateId: 1, claimedAt: new Date(), updatedAt: new Date() },
        { owner: OWNER_B, name: 'b', templateId: 2, claimedAt: new Date(), updatedAt: new Date() },
        { owner: OWNER_C, name: 'c', templateId: 1, claimedAt: new Date(), updatedAt: new Date() },
      ];

      const queryMock = jest.fn(async (sql: string) => {
        if (sql.includes('FROM templates WHERE id = ANY($1)')) {
          return {
            rows: [
              { id: '1', metadata_uri: 'ipfs://t1', creator: OWNER_A, registered_at: new Date('2026-01-01T00:00:00Z') },
              { id: '2', metadata_uri: 'ipfs://t2', creator: OWNER_B, registered_at: new Date('2026-01-02T00:00:00Z') },
            ],
          };
        }
        if (sql.includes('FROM portfolios WHERE owner = ANY($1)')) {
          return {
            rows: [
              {
                token_id: 10,
                owner: OWNER_A,
                template_id: '1',
                ipfs_cid: 'bafy1',
                ipfs_cid_raw: 'bafy1',
                cid_valid: true,
                minted_at: new Date('2026-01-01T00:00:00Z'),
                updated_at: new Date('2026-01-01T00:00:00Z'),
              },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      });

      const expanded = await expandFolders(folders, ['template', 'portfolio'], {
        query: queryMock as never,
      });

      // Exactly 1 query for templates + 1 query for portfolios, regardless of N=3 folders
      expect(queryMock).toHaveBeenCalledTimes(2);
      expect(expanded[0].template?.id).toBe(1);
      expect(expanded[0].portfolio?.tokenId).toBe(10);
      expect(expanded[1].template?.id).toBe(2);
      expect(expanded[1].portfolio).toBeNull();
      expect(expanded[2].template?.id).toBe(1);
    });

    it('expands N portfolios with template & folder in exactly 2 batched ANY($1) queries', async () => {
      const portfolios: Portfolio[] = [
        {
          tokenId: 1,
          owner: OWNER_A,
          templateId: 5,
          ipfsCid: 'bafy1',
          ipfsCidRaw: 'bafy1',
          cidValid: true,
          mintedAt: new Date(),
          updatedAt: new Date(),
        },
        {
          tokenId: 2,
          owner: OWNER_B,
          templateId: 5,
          ipfsCid: 'bafy2',
          ipfsCidRaw: 'bafy2',
          cidValid: true,
          mintedAt: new Date(),
          updatedAt: new Date(),
        },
      ];

      const queryMock = jest.fn(async (sql: string) => {
        if (sql.includes('FROM templates WHERE id = ANY($1)')) {
          return {
            rows: [
              { id: '5', metadata_uri: 'ipfs://t5', creator: OWNER_A, registered_at: new Date() },
            ],
          };
        }
        if (sql.includes('FROM folders WHERE owner = ANY($1)')) {
          return {
            rows: [
              { owner: OWNER_A, name: 'alice', template_id: '5', claimed_at: new Date(), updated_at: new Date() },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      });

      const expanded = await expandPortfolios(portfolios, ['template', 'folder'], {
        query: queryMock as never,
      });

      expect(queryMock).toHaveBeenCalledTimes(2);
      expect(expanded[0].template?.id).toBe(5);
      expect(expanded[0].folder?.name).toBe('alice');
      expect(expanded[1].folder).toBeNull();
    });

    it('expands N templates with folders in exactly 1 batched ANY($1) query', async () => {
      const templates: Template[] = [
        { id: 1, metadataUri: 'ipfs://1', creator: OWNER_A, registeredAt: new Date() },
        { id: 2, metadataUri: 'ipfs://2', creator: OWNER_B, registeredAt: new Date() },
      ];

      const queryMock = jest.fn(async (sql: string) => {
        if (sql.includes('FROM folders WHERE template_id = ANY($1)')) {
          return {
            rows: [
              { owner: OWNER_A, name: 'a', template_id: '1', claimed_at: new Date(), updated_at: new Date() },
              { owner: OWNER_B, name: 'b', template_id: '1', claimed_at: new Date(), updated_at: new Date() },
            ],
          };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      });

      const expanded = await expandTemplates(templates, ['folders'], {
        query: queryMock as never,
      });

      expect(queryMock).toHaveBeenCalledTimes(1);
      expect(expanded[0].folders).toHaveLength(2);
      expect(expanded[1].folders).toEqual([]);
    });
  });
});
