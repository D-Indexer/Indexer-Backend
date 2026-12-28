import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { HttpError } from '../http/errors';

/** Maximum allowed nesting depth for JSON request bodies and parsed query objects. */
export const MAX_JSON_DEPTH = 32;

/** Object property names that can trigger prototype pollution. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * JSON.parse reviver that rejects prototype-pollution keys (`__proto__`,
 * `constructor`, `prototype`) with an HTTP 400 error.
 *
 * Pass directly to `express.json({ reviver: safeJsonReviver })`.
 */
export function safeJsonReviver(key: string, value: unknown): unknown {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new HttpError(400, `Forbidden key "${key}" in JSON payload`);
  }
  return value;
}

/**
 * Recursively inspect a parsed value and throw HTTP 400 if:
 * - any object contains a forbidden prototype-pollution key, or
 * - nesting depth exceeds `maxDepth` (default: 32).
 */
export function validateJsonStructure(
  value: unknown,
  maxDepth = MAX_JSON_DEPTH,
  currentDepth = 0,
): void {
  if (value === null || typeof value !== 'object') {
    return;
  }

  if (currentDepth > maxDepth) {
    throw new HttpError(400, `JSON payload exceeds maximum nesting depth of ${maxDepth}`);
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      validateJsonStructure(value[i], maxDepth, currentDepth + 1);
    }
    return;
  }

  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (FORBIDDEN_KEYS.has(key)) {
      throw new HttpError(400, `Forbidden key "${key}" in JSON payload`);
    }
    validateJsonStructure(
      (value as Record<string, unknown>)[key],
      maxDepth,
      currentDepth + 1,
    );
  }
}

export interface JsonBodyGuardOptions {
  /** Maximum allowed nesting depth. Defaults to `MAX_JSON_DEPTH` (32). */
  maxDepth?: number;
}

/**
 * Express middleware that validates `req.body` against excessive nesting depth
 * and prototype-pollution keys. Mount immediately after `express.json(...)`.
 */
export function jsonBodyGuard(options: JsonBodyGuardOptions = {}): RequestHandler {
  const maxDepth = options.maxDepth ?? MAX_JSON_DEPTH;
  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (req.body !== undefined && req.body !== null && typeof req.body === 'object') {
        validateJsonStructure(req.body, maxDepth, 1);
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

export interface QueryPollutionGuardOptions {
  /** Query parameter names that are explicitly allowed to be arrays. */
  allowArrayParams?: Iterable<string>;
  /**
   * How to handle duplicated non-array query parameters:
   * - `'reject'` (default): respond with HTTP 400.
   * - `'first'`: keep the first value (first-wins normalization).
   */
  mode?: 'reject' | 'first';
  /** Maximum nesting depth for bracketed query objects. Defaults to `MAX_JSON_DEPTH`. */
  maxDepth?: number;
}

/**
 * Express middleware that guards `req.query` against HTTP Parameter Pollution
 * (HPP) and prototype-pollution keys before route handlers or Zod validation run.
 */
export function queryPollutionGuard(options: QueryPollutionGuardOptions = {}): RequestHandler {
  const allowed = new Set(options.allowArrayParams ?? []);
  const mode = options.mode ?? 'reject';
  const maxDepth = options.maxDepth ?? MAX_JSON_DEPTH;

  return (req: Request, _res: Response, next: NextFunction) => {
    try {
      const query = req.query;
      if (!query || typeof query !== 'object') {
        next();
        return;
      }

      const keys = Object.keys(query);
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key)) {
          throw new HttpError(400, `Forbidden query parameter "${key}"`);
        }

        const raw = (query as Record<string, unknown>)[key];

        if (Array.isArray(raw)) {
          if (!allowed.has(key)) {
            if (mode === 'reject') {
              throw new HttpError(400, `Duplicate query parameter "${key}" is not allowed`);
            }
            (query as Record<string, unknown>)[key] = raw[0];
          }
          for (const item of raw) {
            if (item !== null && typeof item === 'object') {
              validateJsonStructure(item, maxDepth, 1);
            }
          }
        } else if (raw !== null && typeof raw === 'object') {
          validateJsonStructure(raw, maxDepth, 1);
        }
      }

      next();
    } catch (err) {
      next(err);
    }
  };
}
