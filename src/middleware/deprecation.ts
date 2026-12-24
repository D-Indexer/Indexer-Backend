import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { logger } from '../utils/logger';

/**
 * Field-level deprecation metadata for a response or request field on a route.
 */
export interface FieldDeprecation {
  /** Dot-separated field path (e.g. `meta.legacyHash`). */
  field: string;
  /** Date (or ISO-8601 string) when the field was deprecated. */
  deprecatedAt: Date | string;
  /** Optional planned removal date (RFC 8594 Sunset). */
  sunsetAt?: Date | string;
  /** Replacement field path, if any. */
  replacement?: string;
  /** Additional migration notes. */
  notes?: string;
}

/**
 * Route- and field-level deprecation metadata driving RFC 9745 `Deprecation`,
 * RFC 8594 `Sunset`, and `Link: <docs>; rel="deprecation"` response headers.
 */
export interface DeprecationMetadata {
  /** Stable identifier for logging and documentation. */
  id: string;
  /** HTTP method (e.g. `GET`, `POST`) or `*` for all methods. */
  method: string;
  /** Express-style route pattern (e.g. `/v1/folders/:address`). */
  path: string;
  /** Date (or ISO-8601 string) when the route was deprecated. */
  deprecatedAt: Date | string;
  /** Optional planned removal date emitted as the RFC 8594 `Sunset` header. */
  sunsetAt?: Date | string;
  /** Documentation URL explaining the deprecation and migration path. */
  docsUrl: string;
  /** Replacement endpoint, if any. */
  replacement?: string;
  /** Optional list of deprecated fields on this route. */
  fields?: readonly FieldDeprecation[];
  /** Additional human-readable migration notes. */
  notes?: string;
}

/**
 * Central registry of deprecated API routes and fields.
 *
 * Add entries here when deprecating an endpoint or response field; the
 * `deprecationMiddleware` emits RFC 9745 / RFC 8594 headers automatically and
 * `formatDeprecationTable` renders the Markdown table for `docs/api.md`.
 */
export const DEPRECATIONS: readonly DeprecationMetadata[] = [];

function toDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid deprecation date: ${String(value)}`);
  }
  return date;
}

/**
 * Format a date as an RFC 9745 structured-field date (`@<unix-seconds>`).
 */
export function formatDeprecationHeader(deprecatedAt: Date | string): string {
  const unixSeconds = Math.floor(toDate(deprecatedAt).getTime() / 1000);
  return `@${unixSeconds}`;
}

/**
 * Format a date as an RFC 8594 `Sunset` HTTP-date (IMF-fixdate).
 */
export function formatSunsetHeader(sunsetAt: Date | string): string {
  return toDate(sunsetAt).toUTCString();
}

function appendLinkHeader(res: Response, docsUrl: string): void {
  const linkValue = `<${docsUrl}>; rel="deprecation"`;
  const existing = res.getHeader('Link');
  if (!existing) {
    res.setHeader('Link', linkValue);
    return;
  }
  const existingStr = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (existingStr.includes(linkValue)) return;
  res.setHeader('Link', `${existingStr}, ${linkValue}`);
}

function compileRoutePattern(pattern: string): RegExp {
  const normalized = pattern.replace(/\/+$/, '') || '/';
  const escaped = normalized
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return '[^/]+';
      if (segment === '*') return '.*';
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return new RegExp(`^${escaped}/?$`);
}

function matchesEntry(req: Request, entry: DeprecationMetadata): boolean {
  if (entry.method !== '*' && entry.method.toUpperCase() !== req.method.toUpperCase()) {
    return false;
  }
  const requestPath = (req.baseUrl ? `${req.baseUrl}${req.path}` : req.path) || '/';
  return compileRoutePattern(entry.path).test(requestPath);
}

function extractClientIdentity(req: Request): { apiKey?: string; clientId?: string } {
  const apiKey = req.header('x-api-key')?.trim();
  const clientId = req.header('x-client-id')?.trim();
  const result: { apiKey?: string; clientId?: string } = {};
  if (apiKey) result.apiKey = apiKey;
  if (clientId) result.clientId = clientId;
  return result;
}

function applyDeprecation(req: Request, res: Response, metadata: DeprecationMetadata): void {
  res.setHeader('Deprecation', formatDeprecationHeader(metadata.deprecatedAt));
  if (metadata.sunsetAt !== undefined) {
    res.setHeader('Sunset', formatSunsetHeader(metadata.sunsetAt));
  }
  appendLinkHeader(res, metadata.docsUrl);

  const identity = extractClientIdentity(req);
  logger.warn('Deprecated API route accessed', {
    deprecationId: metadata.id,
    method: req.method,
    path: req.originalUrl || req.path,
    requestId: req.id,
    apiKey: identity.apiKey ?? null,
    clientId: identity.clientId ?? req.ip ?? 'anonymous',
    sunsetAt: metadata.sunsetAt ? formatSunsetHeader(metadata.sunsetAt) : null,
    replacement: metadata.replacement ?? null,
  });
}

/**
 * Express middleware that emits RFC 9745 `Deprecation`, RFC 8594 `Sunset`, and
 * `Link: <docs>; rel="deprecation"` headers and logs usage with the caller's
 * API key or client id.
 *
 * Accepts either a single `DeprecationMetadata` (for mounting directly on a
 * specific route) or a registry array (for mounting globally on the app).
 */
export function deprecationMiddleware(
  metadataOrEntries: DeprecationMetadata | readonly DeprecationMetadata[] = DEPRECATIONS,
): RequestHandler {
  if (!Array.isArray(metadataOrEntries)) {
    const single = metadataOrEntries as DeprecationMetadata;
    return (req: Request, res: Response, next: NextFunction): void => {
      applyDeprecation(req, res, single);
      next();
    };
  }

  const entries = metadataOrEntries as readonly DeprecationMetadata[];
  return (req: Request, res: Response, next: NextFunction): void => {
    for (const entry of entries) {
      if (matchesEntry(req, entry)) {
        applyDeprecation(req, res, entry);
        break;
      }
    }
    next();
  };
}

function formatDateIso(value: Date | string | undefined): string {
  if (value === undefined) return '—';
  return toDate(value).toISOString().slice(0, 10);
}

/**
 * Render a Markdown table of all registered route- and field-level deprecations
 * suitable for embedding in `docs/api.md`.
 */
export function formatDeprecationTable(
  entries: readonly DeprecationMetadata[] = DEPRECATIONS,
): string {
  const header = [
    '| Scope | Target | Deprecated | Sunset | Replacement | Docs |',
    '| ----- | ------ | ---------- | ------ | ----------- | ---- |',
  ];

  if (entries.length === 0) {
    return [
      ...header,
      '| — | _No active deprecations_ | — | — | — | — |',
    ].join('\n');
  }

  const rows: string[] = [];
  for (const entry of entries) {
    const routeTarget = `\`${entry.method.toUpperCase()} ${entry.path}\``;
    const routeReplacement = entry.replacement ? `\`${entry.replacement}\`` : '—';
    const docsLink = `[Migration guide](${entry.docsUrl})`;
    rows.push(
      `| Route | ${routeTarget} | ${formatDateIso(entry.deprecatedAt)} | ${formatDateIso(entry.sunsetAt)} | ${routeReplacement} | ${docsLink} |`,
    );

    if (entry.fields) {
      for (const field of entry.fields) {
        const fieldTarget = `\`${entry.method.toUpperCase()} ${entry.path}\` → \`${field.field}\``;
        const fieldReplacement = field.replacement ? `\`${field.replacement}\`` : '—';
        rows.push(
          `| Field | ${fieldTarget} | ${formatDateIso(field.deprecatedAt)} | ${formatDateIso(field.sunsetAt ?? entry.sunsetAt)} | ${fieldReplacement} | ${docsLink} |`,
        );
      }
    }
  }

  return [...header, ...rows].join('\n');
}
