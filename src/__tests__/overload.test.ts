import * as perfHooks from 'node:perf_hooks';
import type { Request } from 'express';
import { createOverloadMiddleware } from '../middleware/overload';
import { invokeHandler } from './testUtils';

const histogram = { enable: jest.fn(), disable: jest.fn(), reset: jest.fn(), percentile: jest.fn() };
let now = 0;

jest.mock('node:perf_hooks', () => ({
  monitorEventLoopDelay: jest.fn(),
  performance: { now: jest.fn() },
}));

describe('event-loop load shedding', () => {
  beforeEach(() => {
    now = 0;
    jest.mocked(perfHooks.monitorEventLoopDelay).mockReturnValue(histogram as never);
    jest.mocked(perfHooks.performance.now).mockImplementation(() => now);
  });

  async function statusAfter(p99Ms: number, path = '/templates'): Promise<number | 'next'> {
    histogram.percentile.mockReturnValue(p99Ms * 1e6);
    now += 5_000;
    const { res, next } = await invokeHandler(middleware, { path } as Request, response());
    return next.mock.calls.length > 0 ? 'next' : (jest.mocked(res.status).mock.calls[0]?.[0] ?? 0);
  }

  const response = () => {
    const res = { set: jest.fn(), status: jest.fn(), json: jest.fn() };
    res.status.mockReturnValue(res);
    return res as never;
  };

  let middleware: ReturnType<typeof createOverloadMiddleware>['middleware'];
  beforeEach(() => {
    ({ middleware } = createOverloadMiddleware({
      OVERLOAD_LAG_THRESHOLD_MS: 200,
      OVERLOAD_RETRY_AFTER_S: 1,
    }));
  });

  it('sheds while the last window lagged, and recovers with the next one', async () => {
    await expect(statusAfter(500)).resolves.toBe(503);
    await expect(statusAfter(21)).resolves.toBe('next');
  });

  it('does not count the sampling interval as lag', async () => {
    await expect(statusAfter(215)).resolves.toBe('next');
  });

  it('never sheds health probes', async () => {
    await expect(statusAfter(500, '/health/live')).resolves.toBe('next');
  });
});
