export class HttpError extends Error {
  readonly statusCode: number;
  readonly expose: boolean;
  /** Extra response headers (e.g. `Retry-After`). */
  readonly headers: Record<string, string>;
  /** Optional machine-readable error code (e.g. `invalid_cursor`). */
  readonly code?: string;
  /** Optional structured error details (e.g. allowed fields). */
  readonly details?: unknown;

  constructor(
    statusCode: number,
    message: string,
    expose = statusCode < 500,
    headers: Record<string, string> = {},
    code?: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.expose = expose;
    this.headers = headers;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message: string, details?: unknown, code?: string): HttpError {
  return new HttpError(400, message, true, {}, code, details);
}

export function notFound(message: string): HttpError {
  return new HttpError(404, message);
}

/** 425 Too Early: the indexer has not reached the ledger the client asked for yet. */
export function tooEarly(message: string, headers: Record<string, string> = {}): HttpError {
  return new HttpError(425, message, true, headers);
}
