import { Request, Response, NextFunction } from 'express';
import { errorToProblem, sendProblem } from '../http/errors';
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

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  // #187 – Map pg pool acquisition timeouts to 503 instead of 500.
  const isPoolTimeout = err instanceof Error && err.message.toLowerCase().includes(POOL_TIMEOUT_MSG);

  const { body, headers } = errorToProblem(err, req.id ?? '', { isPoolTimeout });
  const statusCode = body.status;

  logger.error('Request failed', {
    statusCode,
    requestId: req.id,
    method: req.method,
    path: req.originalUrl,
    error: err instanceof Error ? err.message : err,
  });

  const isUnexpected = statusCode >= 500;
  if (isUnexpected) {
    try {
      errorReporter.captureException(err, {
        requestId: req.id,
        method: req.method,
        route: getRouteTemplate(req),
        statusCode,
      });
    } catch (reportErr) {
      logger.warn('Failed to report error', {
        requestId: req.id,
        error: reportErr instanceof Error ? reportErr.message : reportErr,
      });
    }
  }

  if (res.headersSent) {
    res.end();
    return;
  }

  sendProblem(
    res,
    {
      code: body.code,
      status: statusCode,
      detail: body.detail,
      ...(body.errors ? { errors: body.errors } : {}),
      headers,
    },
    req.id ?? ''
  );
}
