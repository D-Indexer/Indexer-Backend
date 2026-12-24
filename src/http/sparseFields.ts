import { badRequest } from './errors';

export type SparseResource = 'folder' | 'portfolio' | 'template';

export interface ResourceFieldSpec {
  readonly fields: readonly string[];
  readonly includes: readonly string[];
}

export const RESOURCE_FIELD_SPECS: Record<SparseResource, ResourceFieldSpec> = {
  folder: {
    fields: ['owner', 'name', 'templateId', 'claimedAt', 'updatedAt', 'moderation'],
    includes: ['template', 'portfolio'],
  },
  portfolio: {
    fields: [
      'tokenId',
      'owner',
      'templateId',
      'ipfsCid',
      'ipfsCidRaw',
      'cidValid',
      'mintedAt',
      'updatedAt',
    ],
    includes: ['template', 'folder'],
  },
  template: {
    fields: ['id', 'metadataUri', 'creator', 'registeredAt'],
    includes: ['folders', 'portfolios'],
  },
};

export interface SparseFieldsOptions {
  /** Requested fields (deduplicated, sorted), or `null` when all fields should be returned. */
  fields: string[] | null;
  /** Requested top-level relations to expand (deduplicated, sorted, max depth 1). */
  include: string[];
  /** Canonical cache/ETag variant key representing effective `fields` and `include`. */
  cacheKey: string;
}

function parseCommaList(raw: unknown, paramName: string): string[] | null {
  if (raw === undefined || raw === null) return null;

  const rawValues: string[] = [];
  if (typeof raw === 'string') {
    rawValues.push(raw);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw badRequest(`Invalid '${paramName}' query parameter`);
      }
      rawValues.push(item);
    }
  } else {
    throw badRequest(`Invalid '${paramName}' query parameter`);
  }

  const tokens = rawValues
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  if (tokens.length === 0) return null;
  return Array.from(new Set(tokens)).sort();
}

/**
 * Parse and validate `fields=` and `include=` query parameters for a resource.
 *
 * - Unknown fields return 400 with the resource's allowed field list.
 * - Unknown includes return 400 with the resource's allowed include list.
 * - Nested includes (e.g. `template.folders`, depth > 1) return 400.
 */
export function parseSparseFields(
  resource: SparseResource,
  query: Record<string, unknown>,
): SparseFieldsOptions {
  const spec = RESOURCE_FIELD_SPECS[resource];
  const allowedFields = new Set(spec.fields);
  const allowedIncludes = new Set(spec.includes);

  const fields = parseCommaList(query.fields, 'fields');
  if (fields !== null) {
    const unknown = fields.filter((f) => !allowedFields.has(f));
    if (unknown.length > 0) {
      throw badRequest(
        `Unknown field(s) for ${resource}: ${unknown.join(', ')}. Allowed fields: ${spec.fields.join(', ')}`,
        {
          resource,
          unknownFields: unknown,
          allowedFields: [...spec.fields],
        },
        'invalid_fields',
      );
    }
  }

  const include = parseCommaList(query.include, 'include') ?? [];
  for (const rel of include) {
    if (rel.includes('.')) {
      throw badRequest(
        `Nested include '${rel}' is not supported (maximum include depth is 1). Allowed includes: ${spec.includes.join(', ')}`,
        {
          resource,
          invalidInclude: rel,
          maxDepth: 1,
          allowedIncludes: [...spec.includes],
        },
        'invalid_include',
      );
    }
    if (!allowedIncludes.has(rel)) {
      throw badRequest(
        `Unknown include '${rel}' for ${resource}. Allowed includes: ${spec.includes.join(', ')}`,
        {
          resource,
          unknownInclude: rel,
          allowedIncludes: [...spec.includes],
        },
        'invalid_include',
      );
    }
  }

  const fieldsKey = fields === null ? '*' : fields.join(',');
  const includeKey = include.length === 0 ? 'none' : include.join(',');
  const cacheKey = `fields=${fieldsKey};include=${includeKey}`;

  return { fields, include, cacheKey };
}

/**
 * Project a single record down to the requested `fields` while preserving any
 * expanded relation keys listed in `include`.
 */
export function projectFields<T extends Record<string, unknown>>(
  record: T,
  fields: string[] | null,
  include: readonly string[] = [],
): Record<string, unknown> {
  if (fields === null) {
    return { ...record };
  }

  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(record, field)) {
      out[field] = record[field];
    }
  }
  for (const rel of include) {
    if (Object.prototype.hasOwnProperty.call(record, rel)) {
      out[rel] = record[rel];
    }
  }
  return out;
}

/** Project every item in a collection using `projectFields`. */
export function projectCollection<T extends Record<string, unknown>>(
  records: readonly T[],
  fields: string[] | null,
  include: readonly string[] = [],
): Record<string, unknown>[] {
  return records.map((record) => projectFields(record, fields, include));
}
