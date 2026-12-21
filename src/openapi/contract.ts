import { extendZodWithOpenApi, OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import type { Folder, Portfolio, Template } from '../types';

/**
 * The public HTTP contract (docs/api.md) as Zod schemas. `docs/openapi.json` and
 * the types of `@d-indexer/client` are generated from it: run
 * `npm run client:generate` after a change.
 */
extendZodWithOpenApi(z);

// ---------------------------------------------------------------------------
// Compile-time link to the domain types
// ---------------------------------------------------------------------------

/** What `res.json` sends for a domain type: dates become ISO strings. */
type Json<T> = T extends Date ? string : T extends object ? { [K in keyof T]: Json<T[K]> } : T;

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/**
 * Fails to compile when a schema and its domain type (`src/types`) differ, so a
 * response field cannot change without the contract changing too.
 */
function matches<Domain>() {
  return <S extends z.ZodTypeAny>(schema: Same<z.infer<S>, Json<Domain>> extends true ? S : never): S =>
    schema as S;
}

// ---------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------

const U32_MAX = 4294967295;
const ADDRESS_EXAMPLE = 'GAPAMTTVHB7RZ5DQHEINZN3GQYRCXXWNCQNQSY5YAU6RKQUYX2QJT2CM';

const address = () =>
  z.string().openapi({ description: 'Stellar address (G… or C…)', example: ADDRESS_EXAMPLE });
const timestamp = () => z.string().openapi({ format: 'date-time' });
const templateId = () => z.number().int().min(0).max(U32_MAX);
const requestId = () => z.string().openapi({ description: 'Same value as the x-request-id header' });

const errorSchema = z
  .object({
    error: z.string(),
    message: z.string().optional(),
    details: z.unknown().optional(),
    requestId: requestId().optional(),
  })
  .openapi('Error');

const archivalSchema = z
  .object({ liveUntilLedger: z.number().int().nullable(), archived: z.boolean() })
  .openapi('Archival');

const moderationSchema = z
  .object({ hidden: z.boolean(), flagged: z.boolean().optional(), reason: z.string().optional() })
  .openapi('Moderation');

const folderSchema = matches<Folder>()(
  z.object({
    owner: address(),
    name: z.string(),
    templateId: templateId().nullable(),
    claimedAt: timestamp(),
    updatedAt: timestamp(),
  })
)
  .extend({ archival: archivalSchema.optional(), moderation: moderationSchema.optional() })
  .openapi('Folder');

const portfolioSchema = matches<Portfolio>()(
  z.object({
    tokenId: z.number().int(),
    owner: address(),
    templateId: templateId(),
    ipfsCid: z
      .string()
      .nullable()
      .openapi({ description: 'CIDv1, or null when the on-chain value is invalid' }),
    ipfsCidRaw: z.string().openapi({ description: 'The CID exactly as stored on-chain' }),
    cidValid: z.boolean(),
    mintedAt: timestamp(),
    updatedAt: timestamp(),
  })
)
  .extend({
    archival: archivalSchema.optional(),
    moderation: moderationSchema.optional(),
    contentRemoved: z.boolean().optional(),
  })
  .openapi('Portfolio');

const templateSchema = matches<Template>()(
  z.object({
    id: templateId(),
    metadataUri: z.string(),
    creator: address().nullable(),
    registeredAt: timestamp(),
  })
)
  .extend({ archival: archivalSchema.optional() })
  .openapi('Template');

const nextCursor = () =>
  z
    .string()
    .nullable()
    .openapi({ description: 'Pass as `cursor` to get the next page; null on the last page' });

const portfolioVersionSchema = z
  .object({
    version: z.number().int(),
    ipfsCid: z.string().nullable(),
    templateId: templateId(),
    ledger: z.number().int(),
    at: timestamp(),
  })
  .openapi('PortfolioVersion');

const portfoliosByCidSchema = z
  .object({
    cid: z.string(),
    current: z.array(z.object({ owner: address(), templateId: templateId(), updatedAt: timestamp() })),
    historical: z
      .array(z.object({ owner: address(), version: z.number().int(), at: timestamp() }))
      .optional(),
  })
  .openapi('PortfoliosByCid');

const uploadSchema = z.object({ cid: z.string(), size: z.number().int() }).openapi('Upload');

const manifestErrorSchema = z
  .object({
    error: z.string(),
    valid: z.literal(false),
    schemaVersion: z.number().int().optional(),
    errors: z.array(z.object({ path: z.string(), message: z.string() })),
    requestId: requestId(),
  })
  .openapi('ManifestError');

const healthSchema = z
  .object({
    status: z.enum(['ok', 'degraded', 'shutting_down']),
    db: z.enum(['ok', 'unreachable']),
    indexer: z.object({
      status: z.string(),
      stale: z.boolean(),
      lagSeconds: z.number().nullable().optional(),
      lastLedger: z.number().int().nullable(),
      lastSuccessAt: timestamp().nullable(),
      lastError: z.string().nullable(),
      leader: z
        .object({ instanceId: z.string(), since: timestamp(), heartbeatAt: timestamp() })
        .nullable()
        .optional(),
      cursorRecovered: z
        .object({ invalidCursor: z.string(), resumedAt: z.unknown(), at: timestamp() })
        .nullable()
        .optional(),
    }),
    requestId: requestId(),
  })
  .openapi('Health');

const dependencySchema = z.object({
  status: z.enum(['ok', 'unreachable', 'skipped']),
  latencyMs: z.number().nullable(),
});

const readinessSchema = z
  .object({
    status: z.enum(['ok', 'degraded', 'shutting_down']),
    dependencies: z.object({ db: dependencySchema, ipfs: dependencySchema }),
    requestId: requestId(),
  })
  .openapi('Readiness');

/** Response schemas, used by the client smoke test to check its test server. */
export const schemas = {
  error: errorSchema,
  folder: folderSchema,
  folderPage: z.object({ items: z.array(folderSchema), nextCursor: nextCursor() }).openapi('FolderPage'),
  portfolio: portfolioSchema,
  portfolioPage: z
    .object({ items: z.array(portfolioSchema), nextCursor: nextCursor() })
    .openapi('PortfolioPage'),
  portfolioVersionPage: z
    .object({ versions: z.array(portfolioVersionSchema), nextCursor: nextCursor() })
    .openapi('PortfolioVersionPage'),
  template: templateSchema,
  upload: uploadSchema,
} as const;

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

type Operation = Parameters<OpenAPIRegistry['registerPath']>[0];

const ERRORS = {
  400: 'Invalid input',
  404: 'Not found',
  500: 'Unexpected error',
  502: 'IPFS node unreachable or returned an error',
  503: 'Overloaded or temporarily disabled; may send Retry-After',
  504: 'IPFS node timed out',
} as const;

const json = (schema: z.ZodTypeAny) => ({ 'application/json': { schema } });

/** The given error statuses, plus the two every route can return. */
function errors(...statuses: (keyof typeof ERRORS)[]): Operation['responses'] {
  return Object.fromEntries(
    [...statuses, 500 as const, 503 as const].map((status) => [
      status,
      { description: ERRORS[status], content: json(errorSchema) },
    ])
  );
}

const ok = (schema: z.ZodTypeAny, description = 'Success') => ({ description, content: json(schema) });

const addressParams = z.object({ address: address() });
const atLedgerQuery = z.object({
  atLedger: z
    .number()
    .int()
    .min(0)
    .optional()
    .openapi({ description: 'Return the state at the end of this ledger' }),
});
const page = {
  limit: z.number().int().min(1).max(100).default(20).optional(),
  cursor: z.string().optional().openapi({ description: '`nextCursor` of the previous page' }),
};
const lookupBody = {
  required: true,
  content: json(z.object({ addresses: z.array(address()).min(1).max(100) })),
};
const lookupResult = (schema: z.ZodTypeAny) =>
  ok(z.record(schema.nullable()), 'Results keyed by address; null when nothing is indexed for it');

const operations: Operation[] = [
  {
    method: 'get',
    path: '/',
    operationId: 'getBanner',
    responses: {
      200: ok(z.object({ name: z.string(), status: z.string(), docs: z.string() })),
      ...errors(),
    },
  },
  {
    method: 'get',
    path: '/health',
    operationId: 'getHealth',
    responses: { ...errors(), 200: ok(healthSchema), 503: ok(healthSchema, 'Database unreachable') },
  },
  {
    method: 'get',
    path: '/health/live',
    operationId: 'getLiveness',
    responses: { 200: ok(z.object({ status: z.literal('ok'), requestId: requestId() })) },
  },
  {
    method: 'get',
    path: '/health/ready',
    operationId: 'getReadiness',
    responses: { ...errors(), 200: ok(readinessSchema), 503: ok(readinessSchema, 'Not ready') },
  },
  {
    method: 'get',
    path: '/folders',
    operationId: 'listFolders',
    request: { query: z.object({ order: z.enum(['claimed_at']).optional(), ...page }) },
    responses: { 200: ok(schemas.folderPage), ...errors(400) },
  },
  {
    method: 'get',
    path: '/folders/{address}',
    operationId: 'getFolder',
    request: { params: addressParams, query: atLedgerQuery },
    responses: { 200: ok(folderSchema), ...errors(400, 404) },
  },
  {
    method: 'get',
    path: '/folders/name/{name}',
    operationId: 'getFolderByName',
    request: { params: z.object({ name: z.string().min(1).max(64) }), query: atLedgerQuery },
    responses: { 200: ok(folderSchema), ...errors(400, 404) },
  },
  {
    method: 'post',
    path: '/folders/lookup',
    operationId: 'lookupFolders',
    request: { body: lookupBody },
    responses: { 200: lookupResult(folderSchema), ...errors(400) },
  },
  {
    method: 'get',
    path: '/portfolios',
    operationId: 'listPortfolios',
    request: { query: z.object({ order: z.enum(['minted_at', 'updated_at']).optional(), ...page }) },
    responses: { 200: ok(schemas.portfolioPage), ...errors(400) },
  },
  {
    method: 'get',
    path: '/portfolios/{address}',
    operationId: 'getPortfolio',
    request: { params: addressParams, query: atLedgerQuery },
    responses: { 200: ok(portfolioSchema), ...errors(400, 404) },
  },
  {
    method: 'get',
    path: '/portfolios/{address}/versions',
    operationId: 'listPortfolioVersions',
    request: { params: addressParams, query: z.object(page) },
    responses: { 200: ok(schemas.portfolioVersionPage), ...errors(400, 404) },
  },
  {
    method: 'get',
    path: '/portfolios/by-cid/{cid}',
    operationId: 'findPortfoliosByCid',
    request: {
      params: z.object({ cid: z.string() }),
      query: z.object({ includeHistorical: z.boolean().optional() }),
    },
    responses: { 200: ok(portfoliosByCidSchema), ...errors(400) },
  },
  {
    method: 'post',
    path: '/portfolios/lookup',
    operationId: 'lookupPortfolios',
    request: { body: lookupBody },
    responses: { 200: lookupResult(portfolioSchema), ...errors(400) },
  },
  {
    method: 'post',
    path: '/portfolios/validate',
    operationId: 'validateManifest',
    request: {
      body: {
        description: 'A manifest following schemas/portfolio-manifest.v1.json',
        required: true,
        content: json(z.record(z.unknown())),
      },
    },
    responses: {
      200: ok(z.object({ valid: z.literal(true), schemaVersion: z.number().int() })),
      422: ok(manifestErrorSchema, 'The manifest is invalid'),
      ...errors(400),
    },
  },
  {
    method: 'get',
    path: '/templates',
    operationId: 'listTemplates',
    request: { query: atLedgerQuery },
    responses: { 200: ok(z.array(templateSchema)), ...errors(400) },
  },
  {
    method: 'get',
    path: '/templates/{id}',
    operationId: 'getTemplate',
    request: { params: z.object({ id: templateId() }), query: atLedgerQuery },
    responses: { 200: ok(templateSchema), ...errors(400, 404) },
  },
  {
    method: 'post',
    path: '/upload',
    operationId: 'uploadFile',
    request: {
      body: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: z.object({ file: z.string().openapi({ format: 'binary' }) }),
          },
        },
      },
    },
    responses: { 201: ok(uploadSchema, 'Stored and pinned'), ...errors(400, 502, 504) },
  },
];

/** Build the OpenAPI 3.1 document for an API version. */
export function buildOpenApiDocument(version: string) {
  const registry = new OpenAPIRegistry();
  for (const operation of operations) registry.registerPath(operation);

  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'D-Indexer API',
      version,
      description: 'Read API for Folder. See docs/api.md for behaviour and examples.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
  });
}
