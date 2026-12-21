/** An error response of the API. `body` has the type the contract gives it. */
export class ApiError<Body = unknown> extends Error {
  readonly status: number;
  readonly body: Body;
  /** Quote this when reporting a problem; it is also in the server logs. */
  readonly requestId: string | null;
  /** Seconds to wait before retrying, when the API sent `Retry-After`. */
  readonly retryAfter: number | null;

  constructor(response: Response, body: Body) {
    super(messageOf(body) ?? `Request failed with status ${response.status}`);
    this.name = 'ApiError';
    this.status = response.status;
    this.body = body;
    this.requestId = response.headers.get('x-request-id');
    const seconds = Number(response.headers.get('retry-after') ?? NaN);
    this.retryAfter = Number.isFinite(seconds) ? seconds : null;
  }
}

function messageOf(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const { message, error } = body as { message?: unknown; error?: unknown };
  return [message, error].find((value): value is string => typeof value === 'string');
}
