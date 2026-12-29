import {
  ERROR_DEFINITIONS,
  ERROR_REGISTRY,
  HttpError,
  badRequest,
  buildProblem,
  definitionForStatus,
  errorToProblem,
  escapeJsonPointer,
  isProblemDetails,
  issuesToProblemErrors,
  notFound,
  sendProblem,
  validationError,
} from '../http/errors';

function fakeResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 0;
  let body: unknown;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    json(payload: unknown) {
      body = payload;
    },
  };
  return {
    res,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    headers,
  };
}

describe('RFC 9457 problem details', () => {
  it('builds a valid problem document for every registered error', () => {
    for (const definition of ERROR_DEFINITIONS) {
      const body = buildProblem(
        { code: definition.code, status: definition.status, detail: definition.description },
        'req-1'
      );
      expect(isProblemDetails(body)).toBe(true);
      expect(body.type).toBe(definition.type);
      expect(body.title).toBe(definition.title);
      expect(body.status).toBe(definition.status);
      expect(body.instance).toBe('req-1');
      expect(body.error).toBe(body.detail);
      expect(ERROR_REGISTRY[definition.code]).toBe(definition);
    }
  });

  it('maps an HttpError to problem+json with the right media type', () => {
    const fake = fakeResponse();
    const { body, headers } = errorToProblem(notFound('Folder not found'), 'req-2');
    expect(isProblemDetails(body)).toBe(true);
    expect(body.status).toBe(404);
    expect(body.type).toMatch(/\/not_found$/);
    sendProblem(fake.res, { code: body.code, status: body.status, detail: body.detail }, 'req-2');
    expect(fake.statusCode).toBe(404);
    expect(fake.headers['Content-Type']).toContain('application/problem+json');
    expect(fake.body).toMatchObject({ status: 404, detail: 'Folder not found' });
    expect(headers).toEqual({});
  });

  it('includes Retry-After and preserves 503 for pool timeouts', () => {
    const { body, headers } = errorToProblem(new Error('timeout'), 'req-3', {
      isPoolTimeout: true,
    });
    expect(body.status).toBe(503);
    expect(headers['Retry-After']).toBe('1');
  });

  it('turns validation issues into JSON Pointers without Zod formatting', () => {
    const errors = issuesToProblemErrors([
      { path: ['address'], message: 'Invalid Stellar address', code: 'invalid_string' },
      { path: ['a/b', 'c~d'], message: 'bad' },
      { path: [], message: 'root problem' },
    ]);
    expect(errors).toEqual([
      { pointer: '/address', detail: 'Invalid Stellar address', code: 'invalid_string' },
      { pointer: '/a~1b/c~0d', detail: 'bad' },
      { pointer: '/', detail: 'root problem' },
    ]);
    expect(escapeJsonPointer('x/y~z')).toBe('x~1y~0z');

    const err = validationError([{ path: ['templateId'], message: 'Must be a number' }]);
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe('validation_failed');
    expect(err.errors?.[0]).toEqual({ pointer: '/templateId', detail: 'Must be a number' });
    expect(errToBody(err).errors?.[0]?.pointer).toBe('/templateId');
  });

  it('falls back from an unknown code to a status-mapped definition', () => {
    expect(definitionForStatus(405).code).toBe('method_not_allowed');
    const err = new HttpError(409, 'already exists', true, { code: 'conflict' });
    const { body } = errorToProblem(err, 'req-4');
    expect(body.type).toMatch(/\/conflict$/);
    expect(body.status).toBe(409);
  });

  it('badRequest marks validation errors as validation_failed', () => {
    const err = badRequest('Bad input', [{ pointer: '/q', detail: 'required' }]);
    expect(err.code).toBe('validation_failed');
    expect(err.errors).toHaveLength(1);
  });
});

function errToBody(err: HttpError) {
  return errorToProblem(err, 'req-5').body;
}
