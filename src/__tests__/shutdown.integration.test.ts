import { fork, type ChildProcess } from 'node:child_process';
import { Agent, get, type IncomingHttpHeaders } from 'node:http';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { SHUTDOWN_MESSAGE } from '../shutdown';
import { fakeDeps } from './appFixture';

/**
 * Runs the API in a child process and shuts it down for real. Windows never
 * delivers SIGTERM to a handler (it kills the process), so there the same
 * shutdown is requested over IPC. Linux and macOS run both routes.
 */
const TRIGGERS: Array<[name: string, trigger: (child: ChildProcess) => void]> = [
  ['an IPC message', (child) => child.send(SHUTDOWN_MESSAGE)],
];
if (process.platform !== 'win32') TRIGGERS.push(['SIGTERM', (child) => child.kill('SIGTERM')]);

const SHUTDOWN_TIMEOUT_MS = 5_000;

interface Api {
  child: ChildProcess;
  port: number;
  message(expected: string): Promise<void>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const children: ChildProcess[] = [];
const agents: Agent[] = [];
const sockets: Socket[] = [];

async function startApi(env: Record<string, string> = {}): Promise<Api> {
  const child = fork(join(__dirname, 'fixtures', 'shutdown-server.ts'), {
    execArgv: ['--require', 'tsx/cjs'],
    env: {
      ...process.env,
      SHUTDOWN_TIMEOUT_MS: String(SHUTDOWN_TIMEOUT_MS),
      SHUTDOWN_FORCE_CLOSE_MS: '4000',
      ...env,
    },
  });
  children.push(child);

  const received: unknown[] = [];
  child.on('message', (message) => received.push(message));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  const until = <T>(find: () => T | undefined): Promise<T> =>
    new Promise((resolve, reject) => {
      const check = () => {
        const found = find();
        if (found === undefined) return;
        child.off('message', check);
        resolve(found);
      };
      child.on('message', check);
      void exited.then(({ code }) => reject(new Error(`API exited early with code ${code}`)));
      check();
    });

  const { port } = await until(() =>
    received.find((message): message is { port: number } => typeof message === 'object' && message !== null)
  );
  return {
    child,
    port,
    exited,
    message: async (expected) => {
      await until(() => received.find((message) => message === expected));
    },
  };
}

function keepAliveAgent(): Agent {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agents.push(agent);
  return agent;
}

interface Reply {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  body: string;
  /** Whether the request went out on a socket an earlier request had opened. */
  reusedSocket: boolean;
}

function send(port: number, path: string, agent: Agent): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = get({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body, reusedSocket: req.reusedSocket })
      );
    });
    req.on('error', reject);
  });
}

function openSocket(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(port, '127.0.0.1', () => resolve(socket));
    sockets.push(socket);
    socket.once('error', reject);
  });
}

afterEach(async () => {
  for (const agent of agents.splice(0)) agent.destroy();
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

describe.each(TRIGGERS)('graceful shutdown on %s', (_name, trigger) => {
  it('finishes the request on a keep-alive socket with Connection: close, then exits 0', async () => {
    const api = await startApi();
    const agent = keepAliveAgent();
    const idleAgent = keepAliveAgent();

    // Two sockets kept alive by a finished request: one stays idle, one is used again.
    const warmUp = await send(api.port, '/health/live', agent);
    expect(warmUp.headers['connection']).toBe('keep-alive');
    await send(api.port, '/health/live', idleAgent);

    const pending = send(api.port, '/templates', agent);
    await api.message('request-started');

    const startedAt = Date.now();
    trigger(api.child);
    await api.message('shutdown-started');

    // New connections are refused while the old request is still running.
    await expect(openSocket(api.port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    api.child.send('finish');
    const reply = await pending;
    expect(reply).toMatchObject({ status: 200, body: '[]', reusedSocket: true });
    expect(reply.headers['connection']).toBe('close');

    await expect(api.exited).resolves.toEqual({ code: 0, signal: null });
    // The idle keep-alive socket did not hold the exit up until the force-close.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  }, 60_000);

  it('answers a request that arrives on an open socket during shutdown with Connection: close', async () => {
    const api = await startApi();
    const agent = keepAliveAgent();
    const pending = send(api.port, '/templates', agent);
    await api.message('request-started');

    // Half a request: the socket is active, so it survives the idle sweep.
    const socket = await openSocket(api.port);
    let received = '';
    socket.on('data', (chunk) => (received += chunk.toString()));
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.write('GET /health/live HTTP/1.1\r\n');
    await send(api.port, '/health/live', keepAliveAgent());

    trigger(api.child);
    await api.message('shutdown-started');
    socket.write('Host: localhost\r\n\r\n');
    await closed;

    expect(received).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
    expect(received).toMatch(/\r\nConnection: close\r\n/i);

    api.child.send('finish');
    await pending;
    await expect(api.exited).resolves.toEqual({ code: 0, signal: null });
  }, 60_000);

  it('exits 1 within SHUTDOWN_TIMEOUT_MS when a request never drains', async () => {
    const api = await startApi({ SHUTDOWN_TIMEOUT_MS: '1500', SHUTDOWN_FORCE_CLOSE_MS: '500' });
    const pending = send(api.port, '/templates', keepAliveAgent());
    pending.catch(() => undefined);
    await api.message('request-started');

    const startedAt = Date.now();
    trigger(api.child);

    await expect(api.exited).resolves.toEqual({ code: 1, signal: null });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    await expect(pending).rejects.toThrow();
  }, 60_000);
});

it('keeps the default force-close deadline inside the shutdown timeout', () => {
  const { env } = fakeDeps();
  expect(env.SHUTDOWN_FORCE_CLOSE_MS).toBeLessThan(env.SHUTDOWN_TIMEOUT_MS);
});
