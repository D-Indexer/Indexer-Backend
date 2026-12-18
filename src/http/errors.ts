export class HttpError extends Error {
  readonly statusCode: number;
  readonly expose: boolean;
  /** Extra response headers (e.g. `Retry-After`). */
  readonly headers: Record<string, string>;

  constructor(statusCode: number, message: string, expose = statusCode < 500, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.expose = expose;
    this.headers = headers;
  }
}

export function badRequest(message: string, details?: unknown): HttpError {
  return new HttpError(400, message, true, details as Record<string, string>);
}

export function notFound(message: string): HttpError {
  return new HttpError(404, message);
}

/** 425 Too Early: the indexer has not reached the ledger the client asked for yet. */
export function tooEarly(message: string, headers: Record<string, string> = {}): HttpError {
  return new HttpError(425, message, true, headers);
}

/* -------------------------------------------------------------------------- */
/* Typed domain errors                                                        */
/* -------------------------------------------------------------------------- */

export type DomainErrorCode =
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID'
  | 'UNAVAILABLE'
  | 'FORBIDDEN'
  | 'UNAUTHORIZED'
  | 'TOO_EARLY'
  | 'INTERNAL';

interface DomainErrorBase {
  /** Stable, machine-readable error code. */
  readonly code: DomainErrorCode;
  /** Human-readable message. Only exposed to clients for whitelisted types. */
  readonly message: string;
  /** Optional structured details (never exposed for non-whitelisted types). */
  readonly details?: unknown;
  /** Optional extra response headers (e.g. `Retry-After`). */
  readonly headers?: Record<string, string>;
  /** Optional underlying cause, kept for logging only. */
  readonly cause?: unknown;
}

export interface NotFoundError extends DomainErrorBase {
  readonly type: 'NotFound';
  readonly code: 'NOT_FOUND';
}

export interface ConflictError extends DomainErrorBase {
  readonly type: 'Conflict';
  readonly code: 'CONFLICT';
}

export interface InvalidError extends DomainErrorBase {
  readonly type: 'Invalid';
  readonly code: 'INVALID';
}

export interface UnavailableError extends DomainErrorBase {
  readonly type: 'Unavailable';
  readonly code: 'UNAVAILABLE';
}

export interface ForbiddenError extends DomainErrorBase {
  readonly type: 'Forbidden';
  readonly code: 'FORBIDDEN';
}

export interface UnauthorizedError extends DomainErrorBase {
  readonly type: 'Unauthorized';
  readonly code: 'UNAUTHORIZED';
}

export interface TooEarlyError extends DomainErrorBase {
  readonly type: 'TooEarly';
  readonly code: 'TOO_EARLY';
}

export interface InternalError extends DomainErrorBase {
  readonly type: 'Internal';
  readonly code: 'INTERNAL';
}

export type DomainError =
  | NotFoundError
  | ConflictError
  | InvalidError
  | UnavailableError
  | ForbiddenError
  | UnauthorizedError
  | TooEarlyError
  | InternalError;

export type DomainErrorType = DomainError['type'];

/* -------------------------------------------------------------------------- */
/* Constructors                                                               */
/* -------------------------------------------------------------------------- */

export function domainNotFound(message: string, details?: unknown): NotFoundError {
  return { type: 'NotFound', code: 'NOT_FOUND', message, details };
}

export function domainConflict(message: string, details?: unknown): ConflictError {
  return { type: 'Conflict', code: 'CONFLICT', message, details };
}

export function domainInvalid(message: string, details?: unknown): InvalidError {
  return { type: 'Invalid', code: 'INVALID', message, details };
}

export function domainUnavailable(
  message: string,
  details?: unknown,
  headers?: Record<string, string>,
): UnavailableError {
  return { type: 'Unavailable', code: 'UNAVAILABLE', message, details, headers };
}

export function domainForbidden(message: string, details?: unknown): ForbiddenError {
  return { type: 'Forbidden', code: 'FORBIDDEN', message, details };
}

export function domainUnauthorized(message: string, details?: unknown): UnauthorizedError {
  return { type: 'Unauthorized', code: 'UNAUTHORIZED', message, details };
}

export function domainTooEarly(
  message: string,
  headers?: Record<string, string>,
  details?: unknown,
): TooEarlyError {
  return { type: 'TooEarly', code: 'TOO_EARLY', message, details, headers };
}

export function domainInternal(message: string, cause?: unknown): InternalError {
  return { type: 'Internal', code: 'INTERNAL', message, cause };
}

/* -------------------------------------------------------------------------- */
/* Exhaustiveness helpers                                                     */
/* -------------------------------------------------------------------------- */

/** Compile-time exhaustiveness check: fails to compile if a union member is unhandled. */
export function assertNever(value: never, context = 'unexpected value'): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`);
}

/* -------------------------------------------------------------------------- */
/* HTTP problem mapping                                                       */
/* -------------------------------------------------------------------------- */

export interface HttpProblem {
  readonly status: number;
  /** RFC 7807-style problem type URI. */
  readonly type: string;
  readonly title: string;
  /** Message safe to send to clients. */
  readonly detail: string;
  readonly code: DomainErrorCode;
  readonly headers: Record<string, string>;
  /** Whether the original message may be exposed to clients. */
  readonly expose: boolean;
}

const PROBLEM_BASE = 'https://errors.example.com/problems/';

/** Error types whose messages are whitelisted for exposure to clients. */
const EXPOSABLE_TYPES: ReadonlySet<DomainErrorType> = new Set<DomainErrorType>([
  'NotFound',
  'Conflict',
  'Invalid',
  'Forbidden',
  'Unauthorized',
  'TooEarly',
]);

const GENERIC_DETAIL = 'An internal error occurred.';

export function isExposable(err: DomainError): boolean {
  return EXPOSABLE_TYPES.has(err.type);
}

export function toHttpProblem(err: DomainError): HttpProblem {
  switch (err.type) {
    case 'NotFound':
      return {
        status: 404,
        type: `${PROBLEM_BASE}not-found`,
        title: 'Not Found',
        detail: err.message,
        code: err.code,
        headers: err.headers ?? {},
        expose: true,
      };
    case 'Conflict':
      return {
        status: 409,
        type: `${PROBLEM_BASE}conflict`,
        title: 'Conflict',
        detail: err.message,
        code: err.code,
        headers: err.headers ?? {},
        expose: true,
      };
    case 'Invalid':
      return {
        status: 400,
        type: `${PROBLEM_BASE}invalid`,
        title: 'Invalid Request',
        detail: err.message,
        code: err.code,
        headers: err.headers ?? {},
        expose: true,
      };
    case 'Unavailable':
      return {
        status: 503,
        type: `${PROBLEM_BASE}unavailable`,
        title: 'Service Unavailable',
        detail: GENERIC_DETAIL,
        code: err.code,
        headers: err.headers ?? {},
        expose: false,
      };
    case 'Forbidden':
      return {
        status: 403,
        type: `${PROBLEM_BASE}forbidden`,
        title: 'Forbidden',
        detail: err.message,
        code: err.code,
        headers: err.headers ?? {},
        expose: true,
      };
    case 'Unauthorized':
      return {
        status: 401,
        type: `${PROBLEM_BASE}unauthorized`,
        title: 'Unauthorized',
        detail: err.message,
        code: err.code,
        headers: err.headers ?? {},
        expose: true,
      };
    case 'TooEarly':
      return {
        status: 425,
        type: `${PROBLEM_BASE}too-early`,
        title: 'Too Early',
        detail: err.message,
        code: err.code,
        headers: err.headers ?? {},
        expose: true,
      };
    case 'Internal':
      return {
        status: 500,
        type: `${PROBLEM_BASE}internal`,
        title: 'Internal Server Error',
        detail: GENERIC_DETAIL,
        code: err.code,
        headers: err.headers ?? {},
        expose: false,
      };
    default:
      return assertNever(err, 'unhandled domain error type');
  }
}

/* -------------------------------------------------------------------------- */
/* CLI exit code mapping                                                      */
/* -------------------------------------------------------------------------- */

export const CLI_EXIT_CODES = {
  OK: 0,
  GENERAL: 1,
  INVALID_USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  FORBIDDEN: 5,
  UNAUTHORIZED: 6,
  UNAVAILABLE: 7,
  TOO_EARLY: 8,
  INTERNAL: 70,
} as const;

export type CliExitCode = (typeof CLI_EXIT_CODES)[keyof typeof CLI_EXIT_CODES];

export function toCliExitCode(err: DomainError): CliExitCode {
  switch (err.type) {
    case 'NotFound':
      return CLI_EXIT_CODES.NOT_FOUND;
    case 'Conflict':
      return CLI_EXIT_CODES.CONFLICT;
    case 'Invalid':
      return CLI_EXIT_CODES.INVALID_USAGE;
    case 'Unavailable':
      return CLI_EXIT_CODES.UNAVAILABLE;
    case 'Forbidden':
      return CLI_EXIT_CODES.FORBIDDEN;
    case 'Unauthorized':
      return CLI_EXIT_CODES.UNAUTHORIZED;
    case 'TooEarly':
      return CLI_EXIT_CODES.TOO_EARLY;
    case 'Internal':
      return CLI_EXIT_CODES.INTERNAL;
    default:
      return assertNever(err, 'unhandled domain error type');
  }
}

/* -------------------------------------------------------------------------- */
/* Normalization                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Coerce an arbitrary thrown value into a typed `DomainError`.
 * Unknown values become `Internal` so internal messages never leak.
 */
export function toDomainError(err: unknown): DomainError {
  if (isDomainError(err)) {
    return err;
  }
  if (err instanceof HttpError) {
    return fromHttpError(err);
  }
  const message = err instanceof Error ? err.message : String(err);
  return domainInternal(message, err);
}

export function isDomainError(err: unknown): err is DomainError {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as { type?: unknown; code?: unknown };
  return typeof candidate.type === 'string' && typeof candidate.code === 'string';
}

function fromHttpError(err: HttpError): DomainError {
  const status = err.statusCode;
  if (status === 400) return domainInvalid(err.message);
  if (status === 401) return domainUnauthorized(err.message);
  if (status === 403) return domainForbidden(err.message);
  if (status === 404) return domainNotFound(err.message);
  if (status === 409) return domainConflict(err.message);
  if (status === 425) return domainTooEarly(err.message, err.headers);
  if (status === 503) return domainUnavailable(err.message, undefined, err.headers);
  return domainInternal(err.message, err);
}