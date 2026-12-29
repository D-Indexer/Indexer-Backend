import {
  scrubError,
  scrubHeaders,
  stripQueryString,
  maskIpAddresses,
  groupingKey,
  createErrorReporter,
  noopErrorReporter,
  type ErrorTransport,
  type ScrubbedPayload,
} from '../utils/errorReporter';

const SENSITIVE = [
  'super-secret-token',
  'password123',
  '192.168.1.42',
  '10.0.0.7',
  'postgres://user:pass@db.internal:5432/app',
  'https://rpc.example.com/v1/abc123key',
];

describe('errorReporter scrubber', () => {
  it('strips query strings from URLs', () => {
    expect(stripQueryString('/api/items?token=abc&x=1')).toBe('/api/items');
    expect(stripQueryString('https://api.example.com/path?key=secret#frag')).toBe(
      'https://api.example.com/path'
    );
  });

  it('masks IP addresses', () => {
    expect(maskIpAddresses('from 192.168.1.42 and 10.0.0.7')).toBe('from [redacted-ip] and [redacted-ip]');
  });

  it('keeps only allow-listed headers', () => {
    const headers = scrubHeaders({
      'content-type': 'application/json',
      'user-agent': 'test-agent',
      authorization: 'Bearer super-secret-token',
      cookie: 'session=password123',
      'x-forwarded-for': '192.168.1.42',
    });
    expect(headers).toEqual({
      'content-type': 'application/json',
      'user-agent': 'test-agent',
    });
  });

  it('groups indexer errors by class and SQLSTATE / RPC code', () => {
    const sqlErr = Object.assign(new Error('boom'), { code: '23505' });
    expect(groupingKey(sqlErr)).toBe('Error|sqlstate:23505');

    const rpcErr = Object.assign(new Error('rpc failed'), { rpcCode: -32000 });
    expect(groupingKey(rpcErr)).toBe('Error|rpc:-32000');
  });

  it('produces a scrubbed payload with no sensitive fields', () => {
    const err = Object.assign(new Error('failed to reach 192.168.1.42'), {
      code: '08006',
    });
    const payload = scrubError(err, {
      requestId: 'req-1',
      route: '/api/items/:id?token=super-secret-token',
      release: '1.2.3',
      environment: 'production',
      process: 'server',
      request: {
        method: 'POST',
        url: '/api/items/1?token=super-secret-token',
        headers: {
          authorization: 'Bearer super-secret-token',
          cookie: 'session=password123',
          'x-forwarded-for': '192.168.1.42',
          'content-type': 'application/json',
        },
        body: { password: 'password123', token: 'super-secret-token' },
      },
      extra: {
        databaseUrl: 'postgres://user:pass@db.internal:5432/app',
        rpcUrl: 'https://rpc.example.com/v1/abc123key',
        clientIp: '10.0.0.7',
      },
    });

    const serialized = JSON.stringify(payload);
    for (const secret of SENSITIVE) {
      expect(serialized).not.toContain(secret);
    }
    expect(payload.request?.url).toBe('/api/items/1');
    expect(payload.route).toBe('/api/items/:id');
    expect(payload.request?.headers).toEqual({ 'content-type': 'application/json' });
    expect(payload.request).not.toHaveProperty('body');
    expect(payload.groupingKey).toBe('Error|sqlstate:08006');
  });

  it('returns the no-op reporter when no DSN is configured', () => {
    const reporter = createErrorReporter({ dsn: '' });
    expect(reporter).toBe(noopErrorReporter);
  });

  it('sends scrubbed payloads through the transport when a DSN is set', () => {
    const send = jest.fn<void, [ScrubbedPayload]>();
    const transport: ErrorTransport = { send };
    const reporter = createErrorReporter({ dsn: 'https://dsn.example.com/1', transport });

    reporter.captureError(new Error('boom at 192.168.1.42'), {
      request: { url: '/x?token=super-secret-token', headers: { cookie: 'password123' } },
    });

    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0]?.[0];
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('super-secret-token');
    expect(serialized).not.toContain('password123');
    expect(serialized).not.toContain('192.168.1.42');
  });
});
