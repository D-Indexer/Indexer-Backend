import {
  DEPRECATIONS,
  DeprecationMetadata,
  deprecationMiddleware,
  formatDeprecationHeader,
  formatDeprecationTable,
  formatSunsetHeader,
} from '../middleware/deprecation';
import { logger } from '../utils/logger';
import { mockResponse } from './testUtils';

describe('deprecation middleware', () => {
  const sampleEntry: DeprecationMetadata = {
    id: 'legacy-folder-lookup',
    method: 'GET',
    path: '/v1/folders/:address',
    deprecatedAt: '2026-01-01T00:00:00.000Z',
    sunsetAt: '2026-06-01T00:00:00.000Z',
    docsUrl: 'https://docs.example.com/api/deprecations#legacy-folder-lookup',
    replacement: 'GET /folders/:address',
    fields: [
      {
        field: 'meta.legacyHash',
        deprecatedAt: '2026-01-01T00:00:00.000Z',
        sunsetAt: '2026-06-01T00:00:00.000Z',
        replacement: 'meta.cid',
      },
    ],
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('formats RFC 9745 Deprecation header as Unix timestamp', () => {
    expect(formatDeprecationHeader('2026-01-01T00:00:00.000Z')).toBe('@1767225600');
  });

  it('formats RFC 8594 Sunset header as IMF-fixdate', () => {
    expect(formatSunsetHeader('2026-06-01T00:00:00.000Z')).toBe('Mon, 01 Jun 2026 00:00:00 GMT');
  });

  it('emits Deprecation, Sunset, and Link headers and logs caller identity', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const req = {
      method: 'GET',
      path: '/v1/folders/GABC123',
      baseUrl: '',
      originalUrl: '/v1/folders/GABC123',
      id: 'req-dep-1',
      ip: '127.0.0.1',
      header: jest.fn((name: string) => {
        const lower = name.toLowerCase();
        if (lower === 'x-api-key') return 'key-abc';
        if (lower === 'x-client-id') return 'client-42';
        return undefined;
      }),
    } as any;
    const res = mockResponse();
    res.getHeader = jest.fn().mockReturnValue(undefined);
    const next = jest.fn();

    const middleware = deprecationMiddleware([sampleEntry]);
    middleware(req, res, next);

    expect(res.setHeader).toHaveBeenCalledWith('Deprecation', '@1767225600');
    expect(res.setHeader).toHaveBeenCalledWith('Sunset', 'Mon, 01 Jun 2026 00:00:00 GMT');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Link',
      '<https://docs.example.com/api/deprecations#legacy-folder-lookup>; rel="deprecation"',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'Deprecated API route accessed',
      expect.objectContaining({
        deprecationId: 'legacy-folder-lookup',
        method: 'GET',
        path: '/v1/folders/GABC123',
        requestId: 'req-dep-1',
        apiKey: 'key-abc',
        clientId: 'client-42',
      }),
    );
    expect(next).toHaveBeenCalled();
  });

  it('appends to an existing Link header without overwriting it', () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const req = {
      method: 'GET',
      path: '/v1/folders/GABC123',
      baseUrl: '',
      originalUrl: '/v1/folders/GABC123',
      id: 'req-dep-2',
      ip: '127.0.0.1',
      header: jest.fn().mockReturnValue(undefined),
    } as any;
    const res = mockResponse();
    res.getHeader = jest.fn().mockReturnValue('<https://example.com/next>; rel="next"');
    const next = jest.fn();

    deprecationMiddleware(sampleEntry)(req, res, next);

    expect(res.setHeader).toHaveBeenCalledWith(
      'Link',
      '<https://example.com/next>; rel="next", <https://docs.example.com/api/deprecations#legacy-folder-lookup>; rel="deprecation"',
    );
    expect(next).toHaveBeenCalled();
  });

  it('does not emit deprecation headers for non-matching routes', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const req = {
      method: 'GET',
      path: '/folders/GABC123',
      baseUrl: '',
      originalUrl: '/folders/GABC123',
      header: jest.fn().mockReturnValue(undefined),
    } as any;
    const res = mockResponse();
    const next = jest.fn();

    deprecationMiddleware([sampleEntry])(req, res, next);

    expect(res.setHeader).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it('renders a Markdown table for empty and populated registries', () => {
    const emptyTable = formatDeprecationTable([]);
    expect(emptyTable).toContain('| Scope | Target | Deprecated | Sunset | Replacement | Docs |');
    expect(emptyTable).toContain('_No active deprecations_');

    const table = formatDeprecationTable([sampleEntry]);
    expect(table).toContain('| Route | `GET /v1/folders/:address` | 2026-01-01 | 2026-06-01 | `GET /folders/:address` |');
    expect(table).toContain('| Field | `GET /v1/folders/:address` → `meta.legacyHash` | 2026-01-01 | 2026-06-01 | `meta.cid` |');
    expect(Array.isArray(DEPRECATIONS)).toBe(true);
  });
});
