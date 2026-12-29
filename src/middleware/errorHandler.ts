import type { ErrorRequestHandler, Request } from 'express';
import { HttpError, sendProblem } from '../http/errors';
import { logger } from '../utils/logger';
import { noopErrorReporter, type ErrorReporter } from '../utils/errorReporter';

function getRouteTemplate(req: Request): string | undefined {
  const routePath = (req.route as { path?: unknown } | undefined)?.path;
  if (typeof routePath === 'string' && routePath.length > 0) {
    return routePath;
  }
  // Fall back to a normalized path: strip query string and replace
  // numeric/hex/uuid-like segments with placeholders so raw URLs are not sent.
  const rawPath = (req.originalUrl || req.url || '').split('?')[0];
  if (!rawPath) {
    return undefined;
  }
  return rawPath
    .replace(/\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-fA-F]{16,}(?=\/|$)/g, '/:id')
    .replace(/\/\d+(?=\/|$)/g, '/:id');
}

/** pg pool exhaustion surfaces as an Error with this message prefix. */
const POOL_TIMEOUT_MSG = 'timeout exceeded when trying to connect';
/** PostgreSQL SQLSTATE for statement_timeout / query_canceled. */
const PG_QUERY_CANCELED = '57014';
/** node-postgres client-side query_timeout error message. */
const PG_QUERY_READ_TIMEOUT_MSG = 'query read timeout';
/** Default Retry-After header value (seconds) for DB statement timeouts. */
const DB_TIMEOUT_RETRY_AFTER_SECONDS = '5';

export function isDbStatementTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  if (code === PG_QUERY_CANCELED) {
    return true;
  }
  if (err instanceof Error && err.message.toLowerCase().includes(PG_QUERY_READ_TIMEOUT_MSG)) {
    return true;
  }
  return false;
}

/** SQLSTATEs raised by statement_timeout (query_canceled) and lock_timeout (lock_not_available). */
const QUERY_TIMEOUT_CODES = ['57014', '55P03'];

/** Final error middleware. Unexpected errors go to `reporter`. */
export function createErrorHandler(reporter: ErrorReporter = noopErrorReporter): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    // #187 – Map pg pool acquisition timeouts to 503 instead of 500.
    const isPoolTimeout = err instanceof Error && err.message.toLowerCase().includes(POOL_TIMEOUT_MSG);

    const statusCode = isPoolTimeout
      ? 503
      : err instanceof HttpError
        ? err.statusCode
        : clientErrorStatus(err);
    const expose = isPoolTimeout || (err instanceof HttpError ? err.expose : statusCode < 500);
    const message = isPoolTimeout
      ? 'Service temporarily overloaded — database pool exhausted. Please retry shortly.'
      : expose && err instanceof Error
        ? err.message
        : 'Internal server error';

    logger.error('Request failed', {
      statusCode,
      requestId: req.id,
      method: req.method,
      path: req.originalUrl,
      error: err instanceof Error ? err.message : err,
    });

    if (statusCode >= 500) {
      const route = getRouteTemplate(req);
      reporter.captureError(err, {
        requestId: req.id,
        ...(route === undefined ? {} : { route }),
        process: 'server',
        extra: { method: req.method, statusCode },
      });
    }

    // Too late for an error body: let Express destroy the connection.
    if (res.headersSent) {
      next(err);
      return;
    }

    if (err instanceof HttpError) {
      for (const [name, value] of Object.entries(err.headers)) res.setHeader(name, value);
    }
    sendProblem(res, { status: statusCode, detail: message, code: err instanceof HttpError ? err.code : undefined, errors: expose && err instanceof HttpError ? err.errors : undefined }, req.id ?? '');
  };
}

/** body-parser and Express errors carry their own 4xx status; everything else is a 500. */
function clientErrorStatus(err: unknown): number {
  if (!(err instanceof Error)) return 500;
  const { status, expose } = err as Error & { status?: unknown; expose?: unknown };
  return expose === true && typeof status === 'number' && status >= 400 && status < 500 ? status : 500;
}

export const errorHandler = createErrorHandler();
