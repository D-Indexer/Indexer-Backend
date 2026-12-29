import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { createLifecycle, createShutdown } from '../shutdown';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };

function response(headersSent = false) {
  return Object.assign(new EventEmitter(), { headersSent, setHeader: jest.fn() });
}

const track = (lifecycle: ReturnType<typeof createLifecycle>, res: ReturnType<typeof response>) =>
  lifecycle.middleware({} as Request, res as unknown as Response, jest.fn());

describe('createLifecycle', () => {
  it('counts responses until they close', () => {
    const lifecycle = createLifecycle();
    const settled = jest.fn();
    lifecycle.onSettled(settled);
    const res = response();

    track(lifecycle, res);
    expect(lifecycle.inFlight()).toBe(1);

    res.emit('close');
    expect(lifecycle.inFlight()).toBe(0);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('marks in-flight and later responses Connection: close, but not ones already sent', () => {
    const lifecycle = createLifecycle();
    const [running, sent, later] = [response(), response(true), response()];
    track(lifecycle, running);
    track(lifecycle, sent);
    expect(running.setHeader).not.toHaveBeenCalled();

    expect(lifecycle.begin()).toBe(true);
    expect(lifecycle.begin()).toBe(false);
    track(lifecycle, later);

    expect(running.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(later.setHeader).toHaveBeenCalledWith('Connection', 'close');
    expect(sent.setHeader).not.toHaveBeenCalled();
    expect(lifecycle.signal.aborted).toBe(true);
  });
});

describe('createShutdown', () => {
  it('runs the steps in order once and resolves to 0', async () => {
    const order: string[] = [];
    const lifecycle = createLifecycle();
    const shutdown = createShutdown({
      lifecycle,
      logger,
      timeoutMs: 1_000,
      steps: ['http', 'database'].map((name) => ({ name, run: async () => void order.push(name) })),
    });

    const first = shutdown('SIGTERM');
    expect(shutdown('SIGINT')).toBe(first);
    await expect(first).resolves.toBe(0);

    expect(order).toEqual(['http', 'database']);
    expect(lifecycle.isShuttingDown()).toBe(true);
  });

  it('resolves to 1 when a step fails or does not drain, and still runs the rest', async () => {
    const last = jest.fn().mockResolvedValue(undefined);
    for (const run of [async () => false, () => Promise.reject(new Error('boom'))]) {
      const shutdown = createShutdown({
        lifecycle: createLifecycle(),
        logger,
        timeoutMs: 1_000,
        steps: [
          { name: 'http', run },
          { name: 'database', run: last },
        ],
      });
      await expect(shutdown('SIGTERM')).resolves.toBe(1);
    }
    expect(last).toHaveBeenCalledTimes(2);
  });

  it('resolves to 1 when a step outlives the timeout', async () => {
    const shutdown = createShutdown({
      lifecycle: createLifecycle(),
      logger,
      timeoutMs: 20,
      steps: [{ name: 'http', run: () => new Promise(() => undefined) }],
    });
    await expect(shutdown('SIGTERM')).resolves.toBe(1);
  });
});
