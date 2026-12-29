/**
 * RFC 9457 (application/problem+json) error model and registry.
 *
 * Every API error response is built from one catalogue entry so clients can
 * switch on `type` (a stable URI) and validation failures use JSON Pointers
 * instead of leaking Zod's internal issue formatting.
 */

export interface ProblemFieldError {
  /** JSON Pointer to the offending field (RFC 6901), e.g. `/address`. */
  pointer: string;
  /** Human-readable explanation. */
  detail: string;
  /** Optional validator code. */
  code?: string;
}

export interface ProblemDetails {
  /** Stable URI identifying the problem type. */
  type: string;
  /** Short, human-readable summary of the problem type. */
  title: string;
  /** HTTP status code. */
  status: number;
  /** Explanation specific to this occurrence. */
  detail: string;
  /** Request id (also echoed in the `x-request-id` header). */
  instance: string;
  /** Stable machine-readable error code. */
  code: string;
  /** Field-level errors for validation failures. */
  errors?: ProblemFieldError[];
  /** @deprecated Legacy field kept for one deprecation period. Use `detail`. */
  error?: string;
  /** Convenience copy of the request id. */
  requestId?: string;
  [extension: string]: unknown;
}

export interface ErrorDefinition {
  code: string;
  status: number;
  title: string;
  type: string;
  description: string;
}

export const PROBLEM_TYPE_BASE = 'https://d-indexer.example/problems/';

function define(code: string, status: number, title: string, description: string): ErrorDefinition {
  return { code, status, title, type: `${PROBLEM_TYPE_BASE}${code}`, description };
}

/**
 * Single source of truth for the error catalogue. docs/api.md is generated from
 * this list by `npm run docs:errors`.
 */
export const ERROR_DEFINITIONS: readonly ErrorDefinition[] = [
  define('bad_request', 400, 'Bad Request', 'The request is malformed or has invalid parameters.'),
  define('validation_failed', 400, 'Validation Failed', 'One or more fields failed validation.'),
  define('invalid_cursor', 400, 'Invalid Cursor', 'The pagination cursor is malformed.'),
  define('invalid_cid', 400, 'Invalid CID', 'The CID is not a valid IPFS content identifier.'),
  define('invalid_path', 400, 'Invalid Path', 'The requested IPFS sub-path is not safe.'),
  define('forbidden', 403, 'Forbidden', 'The request is not permitted.'),
  define('not_found', 404, 'Not Found', 'The requested resource does not exist.'),
  define('method_not_allowed', 405, 'Method Not Allowed', 'The HTTP method is not allowed for this path.'),
  define('conflict', 409, 'Conflict', 'The request conflicts with the current state of the resource.'),
  define('gone', 410, 'Gone', 'The resource or cursor is no longer available.'),
  define('payload_too_large', 413, 'Payload Too Large', 'The request body or file exceeds the size limit.'),
  define('unsupported_media_type', 415, 'Unsupported Media Type', 'The media type is not supported.'),
  define(
    'unprocessable_entity',
    422,
    'Unprocessable Entity',
    'The request is well-formed but semantically invalid.'
  ),
  define('too_early', 425, 'Too Early', 'The indexer has not reached the requested ledger yet.'),
  define('rate_limited', 429, 'Too Many Requests', 'The client has exceeded a rate or quota limit.'),
  define('internal_server_error', 500, 'Internal Server Error', 'An unexpected error occurred.'),
  define('bad_gateway', 502, 'Bad Gateway', 'An upstream dependency returned an invalid response.'),
  define(
    'service_unavailable',
    503,
    'Service Unavailable',
    'The service is temporarily unavailable or overloaded.'
  ),
  define('gateway_timeout', 504, 'Gateway Timeout', 'An upstream dependency timed out.'),
] as const;

export const ERROR_REGISTRY: Readonly<Record<string, ErrorDefinition>> = Object.fromEntries(
  ERROR_DEFINITIONS.map((definition) => [definition.code, definition])
);

const STATUS_FALLBACK_CODES: Record<number, string> = {
  400: 'bad_request',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  409: 'conflict',
  410: 'gone',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable_entity',
  425: 'too_early',
  429: 'rate_limited',
  500: 'internal_server_error',
  502: 'bad_gateway',
  503: 'service_unavailable',
  504: 'gateway_timeout',
};

export function definitionForCode(code: string, status: number): ErrorDefinition {
  return (
    ERROR_REGISTRY[code] ??
    ERROR_REGISTRY[STATUS_FALLBACK_CODES[status] ?? ''] ??
    ERROR_REGISTRY.internal_server_error ??
    define('internal_server_error', 500, 'Internal Server Error', 'An unexpected error occurred.')
  );
}

export function definitionForStatus(status: number): ErrorDefinition {
  return definitionForCode(STATUS_FALLBACK_CODES[status] ?? 'internal_server_error', status);
}

/** Escape a path segment for a JSON Pointer (RFC 6901). */
export function escapeJsonPointer(segment: string | number): string {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * Convert Zod-like issues into problem `errors[]` entries with JSON Pointers.
 * Accepts the structural shape so this module does not depend on Zod.
 */
export function issuesToProblemErrors(
  issues: ReadonlyArray<{
    path: ReadonlyArray<string | number>;
    message: string;
    code?: string;
  }>
): ProblemFieldError[] {
  return issues.map((issue) => ({
    pointer: issue.path.length > 0 ? `/${issue.path.map(escapeJsonPointer).join('/')}` : '/',
    detail: issue.message,
    ...(issue.code !== undefined ? { code: String(issue.code) } : {}),
  }));
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly expose: boolean;
  /** Extra response headers (e.g. `Retry-After`). */
  readonly headers: Record<string, string>;
  /** Registry code; defaults from the status code when omitted. */
  readonly code: string;
  /** Field-level validation errors, if any. */
  readonly errors?: ProblemFieldError[];
  /** @deprecated kept for callers that still read `.details`. */
  readonly details?: unknown;

  constructor(
    statusCode: number,
    message: string,
    expose = statusCode < 500,
    headersOrOptions:
      | Record<string, string>
      | { headers?: Record<string, string>; code?: string; errors?: ProblemFieldError[] } = {}
  ) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.expose = expose;
    const isOptions =
      'headers' in headersOrOptions || 'code' in headersOrOptions || 'errors' in headersOrOptions;
    this.headers = isOptions ? (headersOrOptions.headers ?? {}) : { ...headersOrOptions };
    this.code =
      isOptions && headersOrOptions.code
        ? headersOrOptions.code
        : (STATUS_FALLBACK_CODES[statusCode] ?? 'internal_server_error');
    if (isOptions && headersOrOptions.errors) this.errors = headersOrOptions.errors;
  }
}

export function badRequest(message: string, errors?: ProblemFieldError[]): HttpError {
  return new HttpError(400, message, true, {
    code: errors && errors.length > 0 ? 'validation_failed' : 'bad_request',
    ...(errors && errors.length > 0 ? { errors } : {}),
  });
}

/** Build a validation-failed error from Zod issues. */
export function validationError(
  issues: ReadonlyArray<{ path: ReadonlyArray<string | number>; message: string; code?: string }>,
  message = 'Request validation failed'
): HttpError {
  return new HttpError(400, message, true, {
    code: 'validation_failed',
    errors: issuesToProblemErrors(issues),
  });
}

export function notFound(message: string, code = 'not_found'): HttpError {
  return new HttpError(404, message, true, { code });
}

/** 425 Too Early: the indexer has not reached the ledger the client asked for yet. */
export function tooEarly(message: string, headers: Record<string, string> = {}): HttpError {
  return new HttpError(425, message, true, { code: 'too_early', headers });
}

export interface ProblemInit {
  code?: string;
  detail?: string;
  title?: string;
  type?: string;
  status?: number;
  errors?: ProblemFieldError[];
  headers?: Record<string, string>;
  extensions?: Record<string, unknown>;
}

/** Build a complete RFC 9457 problem document for the given code/status. */
export function buildProblem(
  init: ProblemInit,
  requestId: string,
  instance: string = requestId
): ProblemDetails {
  const status = init.status ?? 500;
  const definition = definitionForCode(init.code ?? '', status);
  const detail = init.detail ?? definition.description;
  return {
    type: init.type ?? definition.type,
    title: init.title ?? definition.title,
    status,
    detail,
    instance,
    code: definition.code,
    // Legacy field kept for one deprecation period.
    error: detail,
    requestId,
    ...(init.errors && init.errors.length > 0 ? { errors: init.errors } : {}),
    ...init.extensions,
  };
}

/** Map any thrown value to a problem document plus response headers. */
export function errorToProblem(
  err: unknown,
  requestId: string,
  options: { isPoolTimeout?: boolean } = {}
): {
  body: ProblemDetails;
  headers: Record<string, string>;
} {
  if (options.isPoolTimeout) {
    const body = buildProblem(
      {
        code: 'service_unavailable',
        status: 503,
        detail: 'Service temporarily overloaded — database pool exhausted. Please retry shortly.',
      },
      requestId
    );
    return { body, headers: { 'Retry-After': '1' } };
  }

  if (err instanceof HttpError) {
    const exposed = err.expose || err.statusCode < 500;
    const body = buildProblem(
      {
        code: err.code,
        status: err.statusCode,
        detail: exposed ? err.message : definitionForCode(err.code, err.statusCode).description,
        ...(err.errors ? { errors: err.errors } : {}),
      },
      requestId
    );
    return { body, headers: err.headers };
  }

  const body = buildProblem(
    {
      code: 'internal_server_error',
      status: 500,
      detail: definitionForCode('internal_server_error', 500).description,
    },
    requestId
  );
  return { body, headers: {} };
}

type ProblemResponse = {
  status: (code: number) => ProblemResponse;
  setHeader: (name: string, value: string) => unknown;
  json: (body: unknown) => unknown;
};

/** Send an RFC 9457 response with the correct media type. */
export function sendProblem(res: ProblemResponse, init: ProblemInit, requestId: string): void {
  const status = init.status ?? 500;
  const body = buildProblem(init, requestId);
  res.status(status);
  res.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
  for (const [name, value] of Object.entries(init.headers ?? {})) {
    res.setHeader(name, value);
  }
  res.json(body);
}

/** Structural validator used by tests to assert every error is a problem doc. */
export function isProblemDetails(value: unknown): value is ProblemDetails {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== 'string' || !record.type.startsWith(PROBLEM_TYPE_BASE)) return false;
  if (typeof record.title !== 'string' || record.title.length === 0) return false;
  if (typeof record.status !== 'number' || record.status < 400 || record.status > 599) return false;
  if (typeof record.detail !== 'string' || record.detail.length === 0) return false;
  if (typeof record.instance !== 'string' || record.instance.length === 0) return false;
  if (record.errors !== undefined) {
    if (!Array.isArray(record.errors)) return false;
    for (const item of record.errors) {
      if (item === null || typeof item !== 'object') return false;
      const field = item as Record<string, unknown>;
      if (typeof field.pointer !== 'string' || !field.pointer.startsWith('/')) return false;
      if (typeof field.detail !== 'string') return false;
    }
  }
  return true;
}
