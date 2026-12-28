import { Request, Response, NextFunction } from 'express';
import { HttpError } from '../http/errors';
import { logger } from '../utils/logger';
import { errorReporter } from '../utils/errorReporter';
import { recordDbTimeoutMetric } from './routeTimeout';
import { getContext } from '../utils/context';

function getRouteTemplate(req: Request): string | undefined {
  const routePath = (req as Request & { route?: { path?: string } }).route?.path;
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

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  // #187 – Map pg pool acquisition timeouts to 503 instead of 500.
  const isPoolTimeout = err instanceof Error && err.message.toLowerCase().includes(POOL_TIMEOUT_MSG);
  // #367 – Map per-route DB statement timeouts (57014 / query_timeout) to 503 with Retry-After.
  const isStatementTimeout = isDbStatementTimeoutError(err);

  if (isStatementTimeout) {
    const routeLabel = getContext()?.routeLabel ?? getRouteTemplate(_req) ?? 'unknown';
    recordDbTimeoutMetric(routeLabel);
    res.setHeader('Retry-After', DB_TIMEOUT_RETRY_AFTER_SECONDS);
  }

  const statusCode =
    isPoolTimeout || isStatementTimeout ? 503 : err instanceof HttpError ? err.statusCode : 500;
  const expose =
    isPoolTimeout || isStatementTimeout ? true : err instanceof HttpError ? err.expose : false;
  const message = isStatementTimeout
    ? 'Service temporarily unavailable — database statement timeout exceeded. Please retry shortly.'
    : isPoolTimeout
      ? 'Service temporarily overloaded — database pool exhausted. Please retry shortly.'
      : expose && err instanceof Error
        ? err.message
        : 'Internal server error';

  logger.error('Request failed', {
    statusCode,
    requestId: _req.id,
    method: _req.method,
    path: _req.originalUrl,
    error: err instanceof Error ? err.message : err,
  });

  const isUnexpected = !(err instanceof HttpError) || statusCode >= 500;
  if (isUnexpected) {
    try {
      errorReporter.captureException(err, {
        requestId: _req.id,
        method: _req.method,
        route: getRouteTemplate(_req),
        statusCode,
      });
    } catch (reportErr) {
      logger.warn('Failed to report error', {
        requestId: _req.id,
        error: reportErr instanceof Error ? reportErr.message : reportErr,
      });
    }
  }

  if (err instanceof HttpError && err.headers) {
    for (const [key, value] of Object.entries(err.headers)) {
      res.setHeader(key, value);
    }
  }

  res.status(statusCode).json({
    error: message,
    ...(err instanceof HttpError && err.code !== undefined ? { code: err.code } : {}),
    ...(err instanceof HttpError && err.details !== undefined ? { details: err.details } : {}),
    requestId: _req.id,
  });
}
