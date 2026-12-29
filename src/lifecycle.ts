import { setTimeout as delay } from 'node:timers/promises';

export type ComponentStatus = 'ok' | 'degraded' | 'failed';

export interface ComponentHealth {
  status: ComponentStatus;
  detail?: string;
}

export interface Component {
  name: string;
  start(signal: AbortSignal): Promise<void> | void;
  stop(deadline: Date): Promise<void> | void;
  health(): ComponentHealth;
}

export interface LifecycleHealth {
  status: ComponentStatus;
  components: Record<string, ComponentHealth>;
}

export interface LifecycleLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const defaultLogger: LifecycleLogger = {
  info: (message, meta) => console.info(message, meta ?? ''),
  warn: (message, meta) => console.warn(message, meta ?? ''),
  error: (message, meta) => console.error(message, meta ?? ''),
};

interface Registration {
  component: Component;
  dependsOn: string[];
}

export interface LifecycleOptions {
  logger?: LifecycleLogger;
  /** Default per-component stop timeout in milliseconds. */
  stopTimeoutMs?: number;
}

const DEFAULT_STOP_TIMEOUT_MS = 10_000;

export class Lifecycle {
  private readonly registrations = new Map<string, Registration>();
  private readonly started: string[] = [];
  private readonly logger: LifecycleLogger;
  private readonly stopTimeoutMs: number;
  private stopping = false;

  constructor(options: LifecycleOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  }

  register(component: Component, dependsOn: string[] = []): this {
    if (this.registrations.has(component.name)) {
      throw new Error(`Component "${component.name}" is already registered`);
    }
    this.registrations.set(component.name, { component, dependsOn: [...dependsOn] });
    return this;
  }

  /** Returns component names in dependency order (dependencies first). */
  private resolveOrder(): string[] {
    const order: string[] = [];
    const visiting = new Set<string>();
    const visited = new Set<string>();

    const visit = (name: string, path: string[]): void => {
      if (visited.has(name)) return;
      if (visiting.has(name)) {
        throw new Error(`Circular dependency detected: ${[...path, name].join(' -> ')}`);
      }
      const registration = this.registrations.get(name);
      if (!registration) {
        throw new Error(`Unknown dependency "${name}" referenced by "${path[path.length - 1] ?? name}"`);
      }
      visiting.add(name);
      for (const dep of registration.dependsOn) {
        visit(dep, [...path, name]);
      }
      visiting.delete(name);
      visited.add(name);
      order.push(name);
    };

    for (const name of this.registrations.keys()) {
      visit(name, []);
    }
    return order;
  }

  async startAll(signal: AbortSignal): Promise<void> {
    const order = this.resolveOrder();
    for (const name of order) {
      const { component } = this.registrations.get(name)!;
      this.logger.info(`[lifecycle] starting ${name}`);
      try {
        await component.start(signal);
      } catch (error) {
        this.logger.error(`[lifecycle] failed to start ${name}`, { error });
        await this.rollback();
        throw error;
      }
      this.started.push(name);
      this.logger.info(`[lifecycle] started ${name}`);
    }
  }

  private async rollback(): Promise<void> {
    const toStop = [...this.started].reverse();
    this.started.length = 0;
    for (const name of toStop) {
      const { component } = this.registrations.get(name)!;
      const deadline = new Date(Date.now() + this.stopTimeoutMs);
      this.logger.warn(`[lifecycle] rolling back ${name}`);
      try {
        await this.stopComponent(component, deadline);
      } catch (error) {
        this.logger.error(`[lifecycle] rollback of ${name} failed`, { error });
      }
    }
  }

  private async stopComponent(component: Component, deadline: Date): Promise<void> {
    const remaining = Math.max(0, deadline.getTime() - Date.now());
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), remaining);
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => component.stop(deadline)),
        timeout,
      ]);
      if (result === 'timeout') {
        this.logger.warn(`[lifecycle] stop of ${component.name} timed out`, {
          deadline: deadline.toISOString(),
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Stops all started components in reverse dependency order. Dependents are
   * always stopped before their dependencies. Each component receives a
   * deadline; a component that exceeds it is logged and abandoned so the
   * remaining components can still stop.
   */
  async stopAll(deadline: Date): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const toStop = [...this.started].reverse();
    this.started.length = 0;
    for (const name of toStop) {
      const { component } = this.registrations.get(name)!;
      this.logger.info(`[lifecycle] stopping ${name}`);
      try {
        await this.stopComponent(component, deadline);
      } catch (error) {
        this.logger.error(`[lifecycle] stop of ${name} failed`, { error });
      }
      this.logger.info(`[lifecycle] stopped ${name}`);
    }
  }

  health(): LifecycleHealth {
    const components: Record<string, ComponentHealth> = {};
    let aggregate: ComponentStatus = 'ok';
    for (const [name, { component }] of this.registrations) {
      let componentHealth: ComponentHealth;
      try {
        componentHealth = component.health();
      } catch (error) {
        componentHealth = {
          status: 'failed',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      components[name] = componentHealth;
      if (componentHealth.status === 'failed') {
        aggregate = 'failed';
      } else if (componentHealth.status === 'degraded' && aggregate === 'ok') {
        aggregate = 'degraded';
      }
    }
    return { status: aggregate, components };
  }
}

/** Helper used by tests and callers that want a simple deadline. */
export function deadlineIn(ms: number): Date {
  return new Date(Date.now() + ms);
}

export { delay };