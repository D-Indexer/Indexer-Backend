import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import { badRequest, HttpError } from '../http/errors';

/**
 * Maximum number of nested objects/arrays accepted in a JSON body. The root
 * container counts as level 1, so 32 nested containers are allowed and the
 * 33rd is rejected before any recursive validator sees the value.
 */
export const MAX_JSON_DEPTH = 32;

/** Keys that can be used to pollute hand-written object merges. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Repeated query parameters that are intentionally array-valued. */
const DEFAULT_ARRAY_KEYS: ReadonlySet<string> = new Set(['topics']);

const UNSAFE_JSON_PREFIX = 'Unsafe JSON: ';

/** Thrown from the JSON `verify` hook; body-parser preserves the message. */
export class UnsafeJsonError extends Error {
  constructor(message: string) {
    super(`${UNSAFE_JSON_PREFIX}${message}`);
    this.name = 'UnsafeJsonError';
  }
}

interface JsonTextIssue {
  message: string;
  offset: number;
}

/**
 * Iterative lexical scan of a raw JSON document. It never builds a JS value
 * and never recurses, so a 100 KB body with thousands of nested containers is
 * rejected after a few dozen characters instead of exhausting the stack.
 *
 * Object keys are decoded with `JSON.parse` (one tiny string at a time) so
 * escaped spellings such as `"\u005f\u005fproto__"` are caught as well.
 */
export function findUnsafeJsonText(text: string): JsonTextIssue | null {
  const containers: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let stringStart = 0;
  let expectKey = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        if (expectKey && containers[containers.length - 1] === '{') {
          const rawKey = text.slice(stringStart + 1, i);
          let key: string | null = null;
          try {
            key = JSON.parse(`"${rawKey}"`) as string;
          } catch {
            // Malformed escape sequences are rejected by JSON.parse below.
          }
          if (key !== null && FORBIDDEN_KEYS.has(key)) {
            return { message: `forbidden key "${key}"`, offset: stringStart };
          }
        }
        expectKey = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      stringStart = i;
      continue;
    }

    if (ch === '{' || ch === '[') {
      depth++;
      if (depth > MAX_JSON_DEPTH) {
        return { message: `nesting exceeds ${MAX_JSON_DEPTH} levels`, offset: i };
      }
      containers.push(ch);
      expectKey = ch === '{';
      continue;
    }

    if (ch === '}' || ch === ']') {
      depth--;
      containers.pop();
      expectKey = false;
      continue;
    }

    if (ch === ',' && containers[containers.length - 1] === '{') {
      expectKey = true;
    }
  }

  return null;
}

/** `express.json({ verify })` hook: guard the raw bytes before parsing them. */
export function verifyJsonBody(
  _req: IncomingMessage,
  _res: ServerResponse,
  body: Buffer,
  _encoding: string
): void {
  const text = typeof body === 'string' ? body : body.toString('utf8');
  const issue = findUnsafeJsonText(text);
  if (issue !== null) {
    throw new UnsafeJsonError(issue.message);
  }
}

/**
 * Converts body-parser failures into 400 responses. The global error handler
 * would otherwise turn them into 500s, and guard violations must be client
 * errors.
 */
export const jsonBodyErrorHandler: ErrorRequestHandler = (err, _req, _res, next) => {
  if (err instanceof Error && err.message.startsWith(UNSAFE_JSON_PREFIX)) {
    next(badRequest(err.message.slice(UNSAFE_JSON_PREFIX.length)));
    return;
  }
  if (err !== null && typeof err === 'object' && 'type' in err && err.type === 'entity.parse.failed') {
    next(badRequest('Malformed JSON body'));
    return;
  }
  next(err);
};

interface ValueFrame {
  value: unknown;
  depth: number;
}

/**
 * Iterative structural check for values that reached the app without passing
 * the raw-body scan (other content types, internal callers, tests).
 */
export function findUnsafeValue(root: unknown): string | null {
  const stack: ValueFrame[] = [{ value: root, depth: 1 }];
  const seen = new WeakSet<object>();

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) break;

    if (frame.depth > MAX_JSON_DEPTH) {
      return `JSON nesting exceeds ${MAX_JSON_DEPTH} levels`;
    }

    const value = frame.value;
    if (value === null || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);

    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key)) return `Forbidden key "${key}"`;
      const child = (value as Record<string, unknown>)[key];
      if (child !== null && typeof child === 'object') {
        stack.push({ value: child, depth: frame.depth + 1 });
      }
    }
  }

  return null;
}

export interface QueryGuardOptions {
  /** What to do when a non-array parameter appears more than once. */
  duplicatePolicy?: 'reject' | 'first';
  /** Parameter names for which repeated values stay an array. */
  arrayKeys?: ReadonlySet<string>;
}

function assertSafeQueryKey(key: string): void {
  for (const segment of key.split(/[.[\]]+/)) {
    if (FORBIDDEN_KEYS.has(segment)) {
      throw badRequest(`Forbidden query parameter "${key}"`);
    }
  }
}

/**
 * Builds a flat, null-prototype query object from the raw query string.
 * `URLSearchParams` decodes keys before they are checked, so percent-encoded
 * spellings of `__proto__` cannot slip through. Repeated scalar keys are a
 * parameter-pollution attempt (rejected by default); bracket notation never
 * creates nested objects because values remain plain strings.
 */
export function normalizeQueryString(
  rawQuery: string,
  options: QueryGuardOptions = {}
): Record<string, string | string[]> {
  const duplicatePolicy = options.duplicatePolicy ?? 'reject';
  const arrayKeys = options.arrayKeys ?? DEFAULT_ARRAY_KEYS;
  const result: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  const seen = new Set<string>();
  const params = new URLSearchParams(rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery);

  for (const [key, value] of params) {
    assertSafeQueryKey(key);

    if (!seen.has(key)) {
      seen.add(key);
      result[key] = value;
      continue;
    }

    if (arrayKeys.has(key)) {
      const previous = result[key];
      result[key] = Array.isArray(previous) ? [...previous, value] : [String(previous), value];
      continue;
    }

    if (duplicatePolicy === 'reject') {
      throw badRequest(`Duplicate query parameter "${key}"`);
    }
    // 'first' policy: keep the already stored value.
  }

  return result;
}

/** Normalises query parsing and re-checks the parsed body before validation. */
export function createBodyGuard(options: QueryGuardOptions = {}): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      const rawUrl = req.originalUrl || req.url || '';
      const questionMark = rawUrl.indexOf('?');
      const rawQuery = questionMark === -1 ? '' : rawUrl.slice(questionMark + 1);
      const query = normalizeQueryString(rawQuery, options);

      // Express 5 exposes req.query through a getter; shadow it per request.
      Object.defineProperty(req, 'query', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: query,
      });

      const bodyIssue = findUnsafeValue(req.body);
      if (bodyIssue !== null) {
        next(badRequest(bodyIssue));
        return;
      }

      const queryIssue = findUnsafeValue(query);
      if (queryIssue !== null) {
        next(badRequest(queryIssue));
        return;
      }

      next();
    } catch (err) {
      next(err instanceof HttpError ? err : badRequest('Malformed query string'));
    }
  };
}

export const bodyGuard = createBodyGuard();
