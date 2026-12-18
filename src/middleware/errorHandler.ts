import { Request, Response, NextFunction } from 'express';
import { HttpError, toHttpProblem } from '../http/errors';
import { logger } from '../utils/logger';
import { errorReporter } from '../utils/errorReporter';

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

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  // #187 – Map pg pool acquisition timeouts to 503 instead of 500.
  const isPoolTimeout = err instanceof Error && err.message.toLowerCase().includes(POOL_TIMEOUT_MSG);

  const problem = isPoolTimeout
    ? {
        statusCode: 503,
        message: 'Service temporarily overloaded — database pool exhausted. Please retry shortly.',
        expose: true,
        details: undefined as unknown,
      }
    : toHttpProblem(err);

  const statusCode = problem.statusCode;
  // Internal messages must never reach clients on 5xx responses.
  const message = statusCode >= 500 ? problem.message : problem.expose ? problem.message : 'Internal server error';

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

  res.status(statusCode).json({
    error: message,
    ...(problem.details !== undefined ? { details: problem.details } : {}),
    requestId: _req.id,
  });
}