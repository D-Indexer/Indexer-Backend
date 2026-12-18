import { Agent, Pool } from 'undici';

export type UpstreamName = 'rpc' | 'kubo' | 'webhook';

export interface DispatcherOptions {
  connections: number;
  pipelining: number;
  keepAliveTimeout: number;
  headersTimeout: number;
  bodyTimeout: number;
}

export interface PoolMetrics {
  connected: number;
  pending: number;
  running: number;
}

export interface DispatcherMetrics {
  rpc: PoolMetrics;
  kubo: PoolMetrics;
  webhook: PoolMetrics;
}

export interface Dispatchers {
  rpc: Agent;
  kubo: Agent;
  webhook: Agent;
  metrics: () => DispatcherMetrics;
  close: () => Promise<void>;
}

const DEFAULT_OPTIONS: Record<UpstreamName, DispatcherOptions> = {
  rpc: {
    connections: 64,
    pipelining: 1,
    keepAliveTimeout: 30_000,
    headersTimeout: 30_000,
    bodyTimeout: 60_000,
  },
  kubo: {
    connections: 32,
    pipelining: 1,
    keepAliveTimeout: 30_000,
    headersTimeout: 30_000,
    bodyTimeout: 120_000,
  },
  webhook: {
    connections: 8,
    pipelining: 1,
    keepAliveTimeout: 10_000,
    headersTimeout: 10_000,
    bodyTimeout: 15_000,
  },
};

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function envPrefix(name: UpstreamName): string {
  return `HTTP_${name.toUpperCase()}`;
}

function readOptions(name: UpstreamName, env: NodeJS.ProcessEnv): DispatcherOptions {
  const defaults = DEFAULT_OPTIONS[name];
  const prefix = envPrefix(name);
  return {
    connections: parsePositiveInt(env[`${prefix}_CONNECTIONS`], defaults.connections),
    pipelining: parsePositiveInt(env[`${prefix}_PIPELINING`], defaults.pipelining),
    keepAliveTimeout: parsePositiveInt(
      env[`${prefix}_KEEP_ALIVE_TIMEOUT`],
      defaults.keepAliveTimeout,
    ),
    headersTimeout: parsePositiveInt(env[`${prefix}_HEADERS_TIMEOUT`], defaults.headersTimeout),
    bodyTimeout: parsePositiveInt(env[`${prefix}_BODY_TIMEOUT`], defaults.bodyTimeout),
  };
}

function toAgentOptions(options: DispatcherOptions): Agent.Options {
  return {
    connections: options.connections,
    pipelining: options.pipelining,
    keepAliveTimeout: options.keepAliveTimeout,
    headersTimeout: options.headersTimeout,
    bodyTimeout: options.bodyTimeout,
  };
}

function toPoolOptions(options: DispatcherOptions): Pool.Options {
  return {
    connections: options.connections,
    pipelining: options.pipelining,
    keepAliveTimeout: options.keepAliveTimeout,
    headersTimeout: options.headersTimeout,
    bodyTimeout: options.bodyTimeout,
  };
}

function readAgentStats(agent: Agent): PoolMetrics {
  const stats = agent.stats;
  if (!stats) {
    return { connected: 0, pending: 0, running: 0 };
  }
  return {
    connected: stats.connected ?? 0,
    pending: stats.pending ?? 0,
    running: stats.running ?? 0,
  };
}

export function createDispatchers(env: NodeJS.ProcessEnv = process.env): Dispatchers {
  const rpcOptions = readOptions('rpc', env);
  const kuboOptions = readOptions('kubo', env);
  const webhookOptions = readOptions('webhook', env);

  const rpc = new Agent(toAgentOptions(rpcOptions));
  const kubo = new Agent(toAgentOptions(kuboOptions));

  // Webhooks get a dedicated dispatcher with a strict per-host connection cap so
  // slow receivers cannot occupy connections needed by RPC or Kubo.
  const webhook = new Agent({
    ...toAgentOptions(webhookOptions),
    connections: webhookOptions.connections,
  });

  const metrics = (): DispatcherMetrics => ({
    rpc: readAgentStats(rpc),
    kubo: readAgentStats(kubo),
    webhook: readAgentStats(webhook),
  });

  const close = async (): Promise<void> => {
    await Promise.allSettled([rpc.close(), kubo.close(), webhook.close()]);
  };

  return { rpc, kubo, webhook, metrics, close };
}

export function createPoolForHost(
  origin: string,
  name: UpstreamName = 'webhook',
  env: NodeJS.ProcessEnv = process.env,
): Pool {
  const options = readOptions(name, env);
  return new Pool(origin, toPoolOptions(options));
}

let defaultDispatchers: Dispatchers | undefined;

export function getDispatchers(): Dispatchers {
  if (!defaultDispatchers) {
    defaultDispatchers = createDispatchers();
  }
  return defaultDispatchers;
}

export async function closeDispatchers(): Promise<void> {
  if (!defaultDispatchers) return;
  const current = defaultDispatchers;
  defaultDispatchers = undefined;
  await current.close();
}