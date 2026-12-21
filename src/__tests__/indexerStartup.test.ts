import { startIndexerProcess, type StartupDependencies } from '../indexer/startup';
import { HealthTracker, createHealthState, evaluateHealth, evaluateReadiness } from '../indexer/httpHealth';

function fakes() {
  const order: string[] = [];
  let lostHandler: ((err?: unknown) => void) | undefined;
  let installedShutdown: ((reason: string) => Promise<void>) | undefined;
  const exited: number[] = [];
  const deps: StartupDependencies = {
    migrate: async () => {
      order.push('migrate');
    },
    acquireLock: async () => {
      order.push('lock');
      return {
        onLost: (handler) => {
          lostHandler = handler;
        },
        release: async () => {
          order.push('release-lock');
        },
      };
    },
    startCacheListener: () => {
      order.push('cache-listener');
    },
    startHealth: async () => {
      order.push('health');
      return {
        close: async () => {
          order.push('close-health');
        },
      };
    },
    createIndexer: () => {
      order.push('create-indexer');
      return {
        start: () => {
          order.push('indexer-start');
        },
        stop: async () => {
          order.push('indexer-stop');
        },
      };
    },
    installProcessHandlers: ({ shutdown }) => {
      order.push('install-handlers');
      installedShutdown = shutdown;
    },
    exit: (code) => {
      exited.push(code);
    },
  };
  return {
    deps,
    order,
    exited,
    loseLock: (err?: unknown) => lostHandler?.(err),
    shutdown: () => installedShutdown?.('test'),
  };
}

describe('indexer startup ordering', () => {
  it('migrates, takes the lock, starts listener, health, then the loop', async () => {
    const { deps, order } = fakes();
    await startIndexerProcess(deps);
    expect(order.slice(0, 6)).toEqual([
      'migrate',
      'lock',
      'cache-listener',
      'health',
      'create-indexer',
      'indexer-start',
    ]);
    expect(order).toContain('install-handlers');
  });

  it('does not start the listener or health server when the lock is held elsewhere', async () => {
    const { deps, order, exited } = fakes();
    deps.acquireLock = async () => {
      order.push('lock');
      throw new Error('Another indexer process holds the indexer lock');
    };
    await expect(startIndexerProcess(deps)).rejects.toThrow(/Another indexer process/);
    expect(order).toEqual(['migrate', 'lock']);
    expect(exited).toEqual([]);
  });

  it('stops everything and exits non-zero when the lock connection is lost', async () => {
    const { deps, order, exited, loseLock } = fakes();
    await startIndexerProcess(deps);
    loseLock(new Error('connection terminated'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(expect.arrayContaining(['close-health', 'indexer-stop', 'release-lock']));
    expect(exited).toEqual([1]);
  });
});

describe('indexer health during startup', () => {
  const config = { pollIntervalMs: 1000, tickWindowMultiplier: 3, staleAfterMs: 60000 };

  it('reports starting until the first successful tick', () => {
    const state = createHealthState();
    expect(evaluateHealth(state, config).status).toBe('starting');
    expect(evaluateReadiness(state, config).status).toBe('starting');

    const tracker = new HealthTracker(config, state);
    tracker.recordTick(1000);
    tracker.recordPage(10, 1000);
    expect(tracker.health(1500).status).toBe('ok');
    expect(tracker.readiness(1500).status).toBe('ok');
  });

  it('readiness is not ok while no page has succeeded', () => {
    const state = createHealthState();
    state.lastTickAt = 1000;
    const report = evaluateReadiness(state, config, 1500);
    expect(report.ok).toBe(false);
    expect(report.status).toBe('starting');
  });
});
