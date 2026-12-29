function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = url.username ? '***' : '';
      url.password = url.password ? '***' : '';
    }
    return url.toString();
  } catch {
    return '[invalid url]';
  }
}

/**
 * Context attached to a captured error. All fields are optional; the scrubber
 * will strip anything sensitive before the payload leaves the process.
 */
export interface ErrorContext {
  /** Correlation id for the request / job that produced the error. */
  requestId?: string;
  /** Route template (e.g. `/api/items/:id`), never the raw URL. */
  route?: string;
  /** Release / version string. */
  release?: string;
  /** Deployment environment (e.g. `production`). */
  environment?: string;
  /** Process that produced the error. */
  process?: 'server' | 'indexer';
  /** Arbitrary extra data; scrubbed aggressively. */
  extra?: Record<string, unknown>;
  /** Raw request info; scrubbed before being sent. */
  request?: {
    method?: string;
    url?: string;
    headers?: Record<string, string | string[] | undefined>;
    body?: unknown;
  };
}

export interface ErrorReporter {
  captureError(err: unknown, context?: ErrorContext): void;
}

/** No-op reporter used when tracking is disabled. */
export const noopErrorReporter: ErrorReporter = {
  captureError() {
    /* intentionally empty */
  },
};

/** Headers that are safe to forward to the tracker. */
export const ALLOWED_HEADERS = ['content-type', 'user-agent', 'accept'] as const;

const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_RE = /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b/g;

/** Mask IPv4 / IPv6 addresses found in a string. */
export function maskIpAddresses(value: string): string {
  return value.replace(IPV4_RE, '[redacted-ip]').replace(IPV6_RE, '[redacted-ip]');
}

/** Strip the query string (and fragment) from a URL, keeping the path. */
export function stripQueryString(value: string): string {
  try {
    const url = new URL(value, 'http://placeholder.local');
    if (url.search || url.hash) {
      url.search = '';
      url.hash = '';
      // Preserve relative form when the input was relative.
      if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
        return `${url.pathname}`;
      }
      return url.toString();
    }
    return value;
  } catch {
    // Not a URL; fall back to naive stripping.
    return value.replace(/[?#].*$/s, '');
  }
}

/** Redact a connection string / URL, keeping only scheme + host. */
export function redactConnectionString(value: string): string {
  try {
    const { protocol, host } = new URL(value);
    return `${protocol}//${host}`;
  } catch {
    return '[redacted-url]';
  }
}

/** Keep only allow-listed headers, lower-cased. */
export function scrubHeaders(
  headers: Record<string, string | string[] | undefined> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, raw] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if ((ALLOWED_HEADERS as readonly string[]).includes(lower) && raw !== undefined) {
      const value = Array.isArray(raw) ? raw.join(', ') : raw;
      out[lower] = maskIpAddresses(value);
    }
  }
  return out;
}

/** Recursively scrub a value: redact URLs, connection strings and IPs. */
export function scrubValue(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    let result = value;
    // Redact anything that looks like a connection string / URL with credentials.
    result = result.replace(
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|https?):\/\/[^\s"']+/gi,
      (match) => redactConnectionString(match)
    );
    result = maskIpAddresses(result);
    return result;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const lower = k.toLowerCase();
      if (
        lower === 'authorization' ||
        lower === 'cookie' ||
        lower === 'set-cookie' ||
        lower === 'password' ||
        lower === 'secret' ||
        lower === 'token' ||
        lower === 'database_url' ||
        lower === 'databaseurl' ||
        lower === 'dsn'
      ) {
        out[k] = '[redacted]';
        continue;
      }
      out[k] = scrubValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Extract a grouping key from an error: class + SQLSTATE / RPC code. */
export function groupingKey(err: unknown): string {
  const parts: string[] = [];
  const name = err instanceof Error ? err.name || err.constructor?.name || 'Error' : typeof err;
  parts.push(name);

  if (err && typeof err === 'object') {
    const anyErr = err as Record<string, unknown>;
    const sqlState = anyErr['code'] ?? anyErr['sqlState'] ?? anyErr['sqlstate'];
    if (typeof sqlState === 'string' && /^[0-9A-Z]{5}$/.test(sqlState)) {
      parts.push(`sqlstate:${sqlState}`);
    } else if (typeof sqlState === 'string') {
      parts.push(`code:${sqlState}`);
    }
    const rpcCode = anyErr['rpcCode'] ?? anyErr['rpc_code'];
    if (typeof rpcCode === 'number' || typeof rpcCode === 'string') {
      parts.push(`rpc:${rpcCode}`);
    }
  }
  return parts.join('|');
}

export interface ScrubbedPayload {
  message: string;
  name: string;
  stack?: string;
  groupingKey: string;
  requestId?: string;
  route?: string;
  release?: string;
  environment?: string;
  process?: string;
  request?: {
    method?: string;
    url?: string;
    headers: Record<string, string>;
  };
  extra?: Record<string, unknown>;
}

/** Build a fully scrubbed payload from an error and its context. */
export function scrubError(err: unknown, context: ErrorContext = {}): ScrubbedPayload {
  const isError = err instanceof Error;
  const message = isError ? err.message : String(err);
  const name = isError ? err.name || 'Error' : typeof err;
  const stack = isError && err.stack ? maskIpAddresses(err.stack) : undefined;

  const payload: ScrubbedPayload = {
    message: maskIpAddresses(message),
    name,
    groupingKey: groupingKey(err),
  };
  if (stack) payload.stack = stack;
  if (context.requestId) payload.requestId = context.requestId;
  if (context.route) payload.route = stripQueryString(context.route);
  if (context.release) payload.release = context.release;
  if (context.environment) payload.environment = context.environment;
  if (context.process) payload.process = context.process;

  if (context.request) {
    const req: NonNullable<ScrubbedPayload['request']> = { headers: scrubHeaders(context.request.headers) };
    if (context.request.method) req.method = context.request.method;
    if (context.request.url) req.url = stripQueryString(context.request.url);
    // Request bodies are always dropped.
    payload.request = req;
  }

  if (context.extra) {
    payload.extra = scrubValue(context.extra) as Record<string, unknown>;
  }

  return payload;
}

/** Transport abstraction so the SDK can be swapped / mocked in tests. */
export interface ErrorTransport {
  send(payload: ScrubbedPayload): void;
}

/** Reporter that scrubs and forwards to a transport. */
export function createScrubbingReporter(transport: ErrorTransport): ErrorReporter {
  return {
    captureError(err: unknown, context?: ErrorContext) {
      try {
        transport.send(scrubError(err, context));
      } catch {
        // Never let the reporter throw into the caller.
      }
    },
  };
}

export interface ErrorReporterOptions {
  dsn?: string;
  release?: string;
  environment?: string;
  transport?: ErrorTransport;
}

/**
 * Factory: returns the no-op reporter when no DSN is configured (zero
 * overhead), otherwise a scrubbing reporter backed by the given transport.
 */
export function createErrorReporter(options: ErrorReporterOptions = {}): ErrorReporter {
  const dsn = options.dsn;
  if (!dsn) return noopErrorReporter;

  const transport: ErrorTransport =
    options.transport ??
    ({
      send(payload: ScrubbedPayload) {
        // Placeholder transport: wire up the third-party SDK here.
        // The payload is already scrubbed at this point.
        void payload;
      },
    } satisfies ErrorTransport);

  return createScrubbingReporter(transport);
}
