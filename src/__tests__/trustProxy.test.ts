import express from 'express';
import request from 'supertest';
import { createApp } from '../app';
import { loadEnv, warnIfTrustProxyUnset } from '../config/env';
import { fakeDeps } from './appFixture';

/** Mounts a route that echoes req.ip under an app's settings, to assert them end to end. */
function ipApp(trustProxy?: string) {
  const deps = fakeDeps(trustProxy === undefined ? {} : { TRUST_PROXY: trustProxy });
  const app = createApp(deps);
  deps.lifecycle.begin(); // Ends the event-loop monitor.
  const echo = express();
  echo.set('trust proxy', app.get('trust proxy'));
  echo.get('/ip', (req, res) => {
    res.json({ ip: req.ip });
  });
  return { app, echo };
}

describe('trust proxy', () => {
  it('uses the left-most untrusted address with TRUST_PROXY=1', async () => {
    const res = await request(ipApp('1').echo).get('/ip').set('X-Forwarded-For', '198.51.100.9, 203.0.113.7');

    expect(res.status).toBe(200);
    expect(res.body.ip).toBe('203.0.113.7');
  });

  it('ignores spoofed X-Forwarded-For with TRUST_PROXY=false', async () => {
    const res = await request(ipApp('false').echo).get('/ip').set('X-Forwarded-For', '203.0.113.7');

    expect(res.status).toBe(200);
    expect(res.body.ip).toMatch(/^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/);
  });

  it('trusts only listed CIDRs', async () => {
    const res = await request(ipApp('10.0.0.0/8').echo).get('/ip').set('X-Forwarded-For', '203.0.113.7');

    // Loopback is not in 10.0.0.0/8, so the header is ignored.
    expect(res.body.ip).not.toBe('203.0.113.7');
  });

  it('exposes the trust proxy setting on the app', () => {
    expect(ipApp('2').app.get('trust proxy')).toBe(2);
    expect(ipApp().app.get('trust proxy')).toBe(false);
  });
});

describe('warnIfTrustProxyUnset', () => {
  const emitWarning = jest.spyOn(process, 'emitWarning').mockImplementation(() => undefined);

  afterEach(() => emitWarning.mockClear());
  afterAll(() => emitWarning.mockRestore());

  it('warns in production without TRUST_PROXY', () => {
    warnIfTrustProxyUnset({ NODE_ENV: 'production', TRUST_PROXY: false });

    expect(emitWarning).toHaveBeenCalledTimes(1);
    expect(emitWarning).toHaveBeenCalledWith(
      expect.stringContaining('TRUST_PROXY is unset'),
      'ConfigurationWarning'
    );
  });

  it('stays quiet when TRUST_PROXY is set, and outside production', () => {
    warnIfTrustProxyUnset({ NODE_ENV: 'production', TRUST_PROXY: 1 });
    warnIfTrustProxyUnset({ NODE_ENV: 'development', TRUST_PROXY: false });

    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('is called by createApp with the injected environment', () => {
    const deps = fakeDeps();
    deps.env = { ...loadEnv(process.env), NODE_ENV: 'production', TRUST_PROXY: false };
    createApp(deps);
    deps.lifecycle.begin();

    expect(emitWarning).toHaveBeenCalledTimes(1);
  });
});
