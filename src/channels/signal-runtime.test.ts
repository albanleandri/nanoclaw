/**
 * Runtime-path tests for the Signal adapter: managed signal-cli daemon,
 * TCP JSON-RPC client failure modes, voice transcription, attachment cleanup,
 * echo-cache expiry, and the env-driven registration factory.
 *
 * signal.test.ts covers the message-shaping happy paths. This file covers the
 * operational failures that a live install actually hit (2026-12-22): a daemon
 * that never became ready, a socket that dropped mid-RPC, and sends that must
 * reject so the host delivery queue retries them instead of marking a lost
 * message delivered.
 *
 * Only process/network boundaries are mocked (child_process, node:net, fetch);
 * the filesystem is real, under a per-test temp dir.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, type Mock, type MockInstance, vi } from 'vitest';

vi.mock('./channel-registry.js', () => ({ registerChannelAdapter: vi.fn() }));
vi.mock('../env.js', () => ({ readEnvFile: vi.fn(() => ({})), readEnvFileByPrefix: vi.fn(() => ({})) }));
vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// Never touch the live service's data/signal-cli.pid from tests.
vi.mock('../config.js', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { DATA_DIR: mkdtempSync(join(tmpdir(), 'signal-runtime-data-')) };
});
vi.mock('node:child_process', () => ({ spawn: vi.fn(), execFileSync: vi.fn(), execSync: vi.fn() }));

type Behavior = 'ok' | 'refuse' | 'hang' | 'connect-then-close' | 'connect-then-error';
type RpcRequest = { id: string; method: string; params: Record<string, unknown> };
type FakeSocket = EventEmitter & {
  destroyed: boolean;
  destroy: Mock<() => void>;
  write: Mock<(data: string) => void>;
};

const net = vi.hoisted(() => ({
  behaviors: [] as Behavior[],
  sockets: [] as FakeSocket[],
  /** Return true when the request was handled; otherwise a `{}` result is sent. */
  responder: null as null | ((req: RpcRequest, sock: FakeSocket) => boolean),
}));

vi.mock('node:net', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    createConnection: vi.fn((_port: number, _host: string, cb?: () => void) => {
      const sock = new EventEmitter() as FakeSocket;
      sock.destroyed = false;
      sock.destroy = vi.fn(() => {
        if (sock.destroyed) return;
        sock.destroyed = true;
        sock.emit('close');
      });
      sock.write = vi.fn((data: string) => {
        const req = JSON.parse(data.trim()) as RpcRequest;
        if (net.responder?.(req, sock)) return;
        process.nextTick(() => sock.emit('data', Buffer.from(JSON.stringify({ id: req.id, result: {} }) + '\n')));
      });
      net.sockets.push(sock);
      const behavior = net.behaviors.shift() ?? 'ok';
      process.nextTick(() => {
        if (behavior === 'ok') cb?.();
        else if (behavior === 'refuse') sock.emit('error', new Error('ECONNREFUSED'));
        else if (behavior === 'connect-then-close') {
          cb?.();
          sock.destroy();
        } else if (behavior === 'connect-then-error') {
          cb?.();
          sock.emit('error', new Error('late error'));
        }
        // 'hang': never connects, never errors.
      });
      return sock;
    }),
  };
});

import { EventEmitter } from 'node:events';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { createConnection } from 'node:net';

import type { ChannelSetup } from './adapter.js';
import { DATA_DIR } from '../config.js';
import { registerChannelAdapter } from './channel-registry.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { createSignalAdapter } from './signal.js';

// Captured before any beforeEach clears mock call history.
const registration = vi.mocked(registerChannelAdapter).mock.calls[0][1];

const ACCOUNT = '+15551234567';
let dataDir: string;

function adapterWith(overrides: Partial<Parameters<typeof createSignalAdapter>[0]> = {}) {
  return createSignalAdapter({
    cliPath: '/opt/signal-cli',
    account: ACCOUNT,
    tcpHost: '127.0.0.1',
    tcpPort: 7583,
    manageDaemon: false,
    signalDataDir: dataDir,
    pidFile: pidFile(),
    ...overrides,
  });
}

function mockSetup() {
  return {
    onInbound: vi.fn(),
    onInboundEvent: vi.fn(),
    onMetadata: vi.fn(),
    onAction: vi.fn(),
  } as unknown as ChannelSetup & Record<'onInbound' | 'onMetadata', ReturnType<typeof vi.fn>>;
}

const pidFile = () => join(dataDir, 'signal-cli.pid');

/** A spawned signal-cli stand-in. `exitOn` lists the signals it obeys. */
function fakeChild(opts: { pid?: number; exitOn?: string[] } = {}) {
  const exitOn = opts.exitOn ?? ['SIGTERM', 'SIGKILL'];
  const child = new EventEmitter() as EventEmitter & {
    pid: number | undefined;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: Mock<(signal: string) => boolean>;
  };
  child.pid = 'pid' in opts ? opts.pid : 4242;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn((sig: string) => {
    if (exitOn.includes(sig)) process.nextTick(() => child.emit('exit', null, sig));
    return true;
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

/** The JSON-RPC client socket (the last connection; earlier ones are readiness probes). */
const rpcSocket = () => net.sockets[net.sockets.length - 1];

function rpcCalls(method: string): RpcRequest[] {
  return net.sockets.flatMap((s) =>
    s.write.mock.calls
      .map((call) => JSON.parse(String(call[0])) as RpcRequest)
      .filter((request) => request.method === method),
  );
}

function push(envelope: unknown, method = 'receive') {
  rpcSocket().emit('data', Buffer.from(JSON.stringify({ method, params: { envelope } }) + '\n'));
}

const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  vi.clearAllMocks();
  net.behaviors = [];
  net.sockets = [];
  net.responder = null;
  dataDir = mkdtempSync(join(tmpdir(), 'signal-runtime-test-'));
  mkdirSync(join(dataDir, 'attachments'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('managed signal-cli daemon', () => {
  // The first connection of a managed setup is the pre-spawn "is the port
  // already taken?" probe; by default nothing is listening yet.
  beforeEach(() => {
    net.behaviors = ['refuse'];
  });

  it('spawns the daemon with the account, forwards its output to logs, and SIGTERMs it on teardown', async () => {
    const child = fakeChild();
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());

    expect(spawn).toHaveBeenCalledWith(
      '/opt/signal-cli',
      [
        '-a',
        ACCOUNT,
        'daemon',
        '--tcp',
        '127.0.0.1:7583',
        '--no-receive-stdout',
        '--receive-mode',
        'on-start',
        '--send-read-receipts',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(adapter.isConnected()).toBe(true);
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('port already in use'), expect.anything());

    child.stdout.emit('data', Buffer.from('ready\n\n'));
    child.stderr.emit('data', Buffer.from('WARN slow network\r\ninfo only\n\n'));
    expect(log.debug).toHaveBeenCalledWith('signal-cli stdout', { line: 'ready' });
    expect(log.warn).toHaveBeenCalledWith('signal-cli stderr', { line: 'WARN slow network' });
    expect(log.debug).toHaveBeenCalledWith('signal-cli stderr', { line: 'info only' });

    await adapter.teardown();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(adapter.isConnected()).toBe(false);
  });

  it('records the daemon PID while it runs and removes it when the daemon exits', async () => {
    fakeChild({ pid: 4242 });
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());
    expect(readFileSync(pidFile(), 'utf-8')).toBe('4242\n');

    await adapter.teardown();
    expect(existsSync(pidFile())).toBe(false);
  });

  it('writes no PID file when spawn produced no process', async () => {
    fakeChild({ pid: undefined });
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());
    expect(existsSync(pidFile())).toBe(false);
    await adapter.teardown();
  });

  it('warns but keeps running when the PID file cannot be written', async () => {
    fakeChild({ pid: 4242 });
    const adapter = adapterWith({ manageDaemon: true, pidFile: join(dataDir, 'missing-dir', 'x.pid') });
    await adapter.setup(mockSetup());
    expect(log.warn).toHaveBeenCalledWith(
      'Signal: could not record signal-cli PID; an orphan would not be reaped',
      expect.objectContaining({ pidFile: join(dataDir, 'missing-dir', 'x.pid') }),
    );
    expect(adapter.isConnected()).toBe(true);
    await adapter.teardown();
  });

  it('warns when something already listens on the daemon port before spawning', async () => {
    net.behaviors = ['ok'];
    fakeChild();
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());
    expect(log.warn).toHaveBeenCalledWith(
      'Signal: port already in use before spawning signal-cli; another daemon may hold the account',
      { host: '127.0.0.1', port: 7583 },
    );
    await adapter.teardown();
  });

  // Regression (2026-12-22): signal-cli ignored SIGTERM, teardown awaited its
  // exit forever, systemd (KillMode=process) SIGKILLed only Node, and the
  // orphaned daemon kept the account lock and port across restarts.
  it('escalates to SIGKILL when the daemon ignores SIGTERM, so shutdown cannot hang', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const child = fakeChild({ exitOn: ['SIGKILL'] });
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());

    const teardown = adapter.teardown();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(child.kill).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await teardown;

    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(log.warn).toHaveBeenCalledWith('Signal: signal-cli daemon ignored SIGTERM, sending SIGKILL', {
      pid: 4242,
    });
    expect(log.error).not.toHaveBeenCalled();
  });

  it('gives up waiting (and says so) if the daemon survives SIGKILL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const child = fakeChild({ exitOn: [] });
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());

    const teardown = adapter.teardown();
    await vi.advanceTimersByTimeAsync(7_000);
    await teardown;
    expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(log.error).toHaveBeenCalledWith('Signal: signal-cli daemon did not exit after SIGKILL', { pid: 4242 });
  });

  it('omits -a when no account is configured', async () => {
    fakeChild();
    const adapter = adapterWith({ manageDaemon: true, account: '' });
    await adapter.setup(mockSetup());
    expect(vi.mocked(spawn).mock.calls[0][1]).not.toContain('-a');
    await adapter.teardown();
  });

  it.each([
    [1, null, 'code 1'],
    [1, 'SIGKILL', 'signal SIGKILL'],
  ])(
    'logs an abnormal exit (code %s, signal %s) and does not re-kill an exited daemon',
    async (code, signal, reason) => {
      const child = fakeChild();
      const adapter = adapterWith({ manageDaemon: true });
      await adapter.setup(mockSetup());

      child.emit('exit', code, signal);
      expect(log.error).toHaveBeenCalledWith('signal-cli daemon exited', { reason });

      await adapter.teardown();
      expect(child.kill).not.toHaveBeenCalled();
    },
  );

  it('stays quiet on a clean exit and records spawn errors', async () => {
    const child = fakeChild();
    const adapter = adapterWith({ manageDaemon: true });
    await adapter.setup(mockSetup());
    child.emit('exit', 0, null);
    expect(log.error).not.toHaveBeenCalled();
    await adapter.teardown();

    net.behaviors = ['refuse'];
    const broken = fakeChild();
    const second = adapterWith({ manageDaemon: true });
    await second.setup(mockSetup());
    const err = new Error('EACCES');
    broken.emit('error', err);
    expect(log.error).toHaveBeenCalledWith('signal-cli spawn error', { err });
    await second.teardown();
    expect(broken.kill).not.toHaveBeenCalled();
  });

  it('fails setup without polling further when the daemon exits before becoming reachable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const child = fakeChild();
    net.behaviors.push('refuse');
    const adapter = adapterWith({ manageDaemon: true });
    const setup = adapter.setup(mockSetup());
    const settled = expect(setup).rejects.toThrow(/Signal daemon failed to start/);

    await vi.advanceTimersByTimeAsync(0);
    child.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(1000);
    await settled;

    // Pre-spawn probe + one readiness probe.
    expect(net.sockets).toHaveLength(2);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('retries the readiness probe once per second until the daemon listens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    fakeChild();
    net.behaviors.push('refuse', 'refuse', 'ok');
    const adapter = adapterWith({ manageDaemon: true });
    const setup = adapter.setup(mockSetup());

    await vi.advanceTimersByTimeAsync(2000);
    await setup;
    expect(adapter.isConnected()).toBe(true);
    // Pre-spawn probe, three readiness probes, then the RPC connection.
    expect(net.sockets).toHaveLength(5);
    await adapter.teardown();
  });

  it('gives up after 30s and stops the daemon it spawned', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const child = fakeChild();
    net.behaviors.push(...Array<Behavior>(40).fill('refuse'));
    const adapter = adapterWith({ manageDaemon: true });
    const settled = expect(adapter.setup(mockSetup())).rejects.toThrow(/failed to start/);

    await vi.advanceTimersByTimeAsync(31_000);
    await settled;
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('orphaned daemon from a previous run', () => {
  // Simulated OS process table for process.kill(pid, sig).
  let procs: Map<number, { command: string; exitsOn: string[] }>;
  let killSpy: MockInstance<typeof process.kill>;

  beforeEach(() => {
    net.behaviors = ['refuse'];
    procs = new Map();
    killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
      const p = procs.get(pid);
      if (pid === 31337) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      if (!p) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      if (sig !== 0 && p.exitsOn.includes(String(sig))) procs.delete(pid);
      return true;
    }) as typeof process.kill);
    vi.mocked(execFileSync).mockImplementation(((cmd: string, args: string[]) => {
      if (cmd !== 'ps') throw new Error(`unexpected ${cmd}`);
      const p = procs.get(Number(args[args.length - 1]));
      if (!p) throw new Error('ps: no such process');
      return `${p.command}\n`;
    }) as unknown as typeof execFileSync);
  });

  afterEach(() => {
    killSpy.mockRestore();
    vi.mocked(execFileSync).mockReset();
  });

  async function startWithPidFile(contents: string) {
    writeFileSync(pidFile(), contents);
    fakeChild({ pid: 5000 });
    const adapter = adapterWith({ manageDaemon: true });
    const setup = adapter.setup(mockSetup());
    return { adapter, setup };
  }

  const signalsTo = (pid: number) => killSpy.mock.calls.filter(([p, s]) => p === pid && s !== 0).map(([, s]) => s);

  it('stops a recorded daemon that exits on SIGTERM, then starts a fresh one', async () => {
    procs.set(777, {
      command: '/home/u/.local/bin/signal-cli -a +1 daemon --tcp 127.0.0.1:7583',
      exitsOn: ['SIGTERM'],
    });
    const { adapter, setup } = await startWithPidFile('777\n');
    await setup;

    expect(signalsTo(777)).toEqual(['SIGTERM']);
    expect(log.warn).toHaveBeenCalledWith('Signal: stopping orphaned signal-cli daemon from a previous run', {
      pid: 777,
    });
    expect(spawn).toHaveBeenCalled();
    expect(readFileSync(pidFile(), 'utf-8')).toBe('5000\n');
    await adapter.teardown();
  });

  it('SIGKILLs a recorded daemon that ignores SIGTERM', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    procs.set(777, { command: 'signal-cli daemon --tcp 127.0.0.1:7583', exitsOn: ['SIGKILL'] });
    const { adapter, setup } = await startWithPidFile('777');
    await vi.advanceTimersByTimeAsync(5_200);
    await setup;

    expect(signalsTo(777)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(log.error).not.toHaveBeenCalled();
    await adapter.teardown();
  });

  it('logs and carries on when the orphan survives SIGKILL', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    procs.set(777, { command: 'signal-cli daemon', exitsOn: [] });
    const { adapter, setup } = await startWithPidFile('777');
    await vi.advanceTimersByTimeAsync(7_500);
    await setup;

    expect(signalsTo(777)).toEqual(['SIGTERM', 'SIGKILL']);
    expect(log.error).toHaveBeenCalledWith('Signal: orphaned signal-cli daemon survived SIGKILL', { pid: 777 });
    await adapter.teardown();
  });

  it.each([
    ['a reused PID running something else', '888', () => procs.set(888, { command: 'vim notes.txt', exitsOn: [] })],
    ['a PID that ps cannot describe', '31337', () => undefined],
  ])('never signals %s', async (_label, contents, plant) => {
    plant();
    const { adapter, setup } = await startWithPidFile(contents);
    await setup;

    expect(signalsTo(Number(contents))).toEqual([]);
    expect(log.debug).toHaveBeenCalledWith('Signal: PID file points at an unrelated process, ignoring', {
      pid: Number(contents),
    });
    await adapter.teardown();
  });

  it.each([
    ['a dead PID', '999'],
    ['garbage', 'not-a-pid'],
    ['a non-positive PID', '0'],
  ])('discards a PID file holding %s without signalling anything', async (_label, contents) => {
    const { adapter, setup } = await startWithPidFile(contents);
    await setup;

    expect(killSpy.mock.calls.filter(([, s]) => s !== 0)).toEqual([]);
    expect(readFileSync(pidFile(), 'utf-8')).toBe('5000\n');
    await adapter.teardown();
  });
});

describe('unmanaged daemon reachability', () => {
  it('times out a probe that neither connects nor errors after 5s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    net.behaviors = ['hang'];
    const adapter = adapterWith();
    const settled = expect(adapter.setup(mockSetup())).rejects.toMatchObject({
      name: 'NetworkError',
      message: expect.stringContaining('127.0.0.1:7583'),
    });
    await vi.advanceTimersByTimeAsync(5000);
    await settled;
  });

  it('ignores a socket error that arrives after the probe already succeeded', async () => {
    net.behaviors = ['connect-then-error'];
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    expect(adapter.isConnected()).toBe(true);
    await adapter.teardown();
  });

  it('rejects setup when the RPC connection itself is refused', async () => {
    net.behaviors = ['ok', 'refuse'];
    await expect(adapterWith().setup(mockSetup())).rejects.toThrow('ECONNREFUSED');
  });
});

describe('TCP JSON-RPC client', () => {
  it('tolerates a socket that drops right after connecting: profile/config RPCs fail softly', async () => {
    net.behaviors = ['ok', 'connect-then-close'];
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    expect(log.debug).toHaveBeenCalledWith('Signal: could not set profile name');
    expect(log.debug).toHaveBeenCalledWith('Signal: could not enable typing indicators');
    await adapter.teardown();
  });

  it('logs socket errors that happen after the connection is established', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    const err = new Error('EPIPE');
    rpcSocket().emit('error', err);
    expect(log.warn).toHaveBeenCalledWith('Signal TCP socket error', { err });
    await adapter.teardown();
  });

  it('rejects in-flight RPCs when the connection closes, so delivery is retried', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    net.responder = (req) => req.method === 'send'; // swallow: never answered
    const delivery = adapter.deliver('+15555550123', null, { kind: 'chat', content: { text: 'hi' } });
    await flush();
    rpcSocket().destroy();
    await expect(delivery).rejects.toThrow('Signal TCP connection closed');
    expect(log.warn).toHaveBeenCalledWith(
      'Signal channel lost TCP connection to signal-cli daemon',
      expect.any(Object),
    );
    await adapter.teardown();
  });

  it('times out an unanswered RPC after 15s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    net.responder = (req) => req.method === 'send';
    const delivery = expect(
      adapter.deliver('+15555550123', null, { kind: 'chat', content: { text: 'hi' } }),
    ).rejects.toThrow('Signal RPC timeout: send');
    await vi.advanceTimersByTimeAsync(15_000);
    await delivery;
    await adapter.teardown();
  });

  it('uses a generic message for RPC errors without one', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    net.responder = (req, sock) => {
      process.nextTick(() => sock.emit('data', Buffer.from(JSON.stringify({ id: req.id, error: {} }) + '\n')));
      return true;
    };
    await expect(adapter.deliver('+15555550123', null, { kind: 'chat', content: 'hi' })).rejects.toThrow(
      'Signal RPC error',
    );
    await adapter.teardown();
  });

  it('reassembles notifications split across chunks and skips junk, unknown ids, and non-receive methods', async () => {
    const cfg = mockSetup();
    const adapter = adapterWith();
    await adapter.setup(cfg);
    const sock = rpcSocket();

    sock.emit('data', Buffer.from('not json\n\n'));
    sock.emit('data', Buffer.from(JSON.stringify({ id: 'stale', result: {} }) + '\n'));
    sock.emit('data', Buffer.from(JSON.stringify({ method: 'receive' }) + '\n'));
    push({ sourceNumber: '+15555550123', dataMessage: { message: 'ignored' } }, 'other');
    const line = JSON.stringify({
      method: 'receive',
      params: { envelope: { sourceNumber: '+15555550123', dataMessage: { message: 'split' } } },
    });
    sock.emit('data', Buffer.from(line.slice(0, 20)));
    sock.emit('data', Buffer.from(line.slice(20) + '\n'));
    await flush();

    expect(log.debug).toHaveBeenCalledWith('Signal TCP: unparseable line', { line: 'not json' });
    expect(cfg.onInbound).toHaveBeenCalledTimes(1);
    expect(cfg.onInbound.mock.calls[0][2].content.text).toBe('split');
    await adapter.teardown();
  });
});

describe('inbound edge cases', () => {
  async function connected() {
    const cfg = mockSetup();
    const adapter = adapterWith();
    await adapter.setup(cfg);
    return { cfg, adapter };
  }

  it('drops envelopes with no data, no text, or no identifiable sender', async () => {
    const { cfg, adapter } = await connected();
    push({ sourceNumber: '+15555550123' });
    push({
      sourceNumber: '+15555550123',
      dataMessage: { message: '   ', attachments: [{ contentType: 'audio/aac' }] },
    });
    push({ dataMessage: { message: 'who am I' } });
    await flush();
    expect(cfg.onInbound).not.toHaveBeenCalled();
    await adapter.teardown();
  });

  it('falls back through sender identifiers and synthesizes chat names and timestamps', async () => {
    const { cfg, adapter } = await connected();
    push({ sourceUuid: ' uuid-1 ', dataMessage: { message: 'a' } });
    push({ source: 'legacy-id', sourceName: '  ', dataMessage: { message: 'b', groupV2: { id: 'abcdefghijk' } } });
    await flush();

    expect(cfg.onMetadata).toHaveBeenCalledWith('uuid-1', 'uuid-1', false);
    expect(cfg.onMetadata).toHaveBeenCalledWith('group:abcdefghijk', 'Group abcdefgh', true);
    const [, , groupMsg] = cfg.onInbound.mock.calls[1];
    expect(groupMsg.content.senderName).toBe('legacy-id');
    expect(groupMsg.isMention).toBeUndefined();
    expect(Date.parse(groupMsg.timestamp)).not.toBeNaN();
    await adapter.teardown();
  });

  it('resolves several, unsorted, overlapping and anonymous mentions', async () => {
    const { cfg, adapter } = await connected();
    push({
      sourceNumber: '+15555550123',
      dataMessage: {
        message: '￼ hi ￼ yo ￼',
        mentions: [
          { start: 10, uuid: 'abcdef1234' },
          { length: 1, number: '+1999' },
          { start: 0, length: 1, name: 'Overlap' },
          { start: 5, length: 1 },
        ],
      },
    });
    await flush();
    expect(cfg.onInbound.mock.calls[0][2].content.text).toBe('@+1999 hi @someone yo @abcdef12');
    await adapter.teardown();
  });

  it.each([
    [
      { authorNumber: '+1222', id: 7, text: 'q' },
      { id: '7', sender: '+1222', text: 'q' },
    ],
    [{ author: 'legacy' }, { id: undefined, sender: 'legacy', text: '' }],
    [{ authorUuid: 'u-1' }, { id: undefined, sender: 'u-1', text: '' }],
    [{}, { id: undefined, sender: 'someone', text: '' }],
  ])('maps quote %j to replyTo', async (quote, replyTo) => {
    const { cfg, adapter } = await connected();
    push({ sourceNumber: '+15555550123', dataMessage: { message: 'reply', quote } });
    await flush();
    expect(cfg.onInbound.mock.calls[0][2].content.replyTo).toEqual(replyTo);
    await adapter.teardown();
  });

  it('appends image references after message text', async () => {
    const { cfg, adapter } = await connected();
    push({
      sourceNumber: '+15555550123',
      dataMessage: { message: 'look', attachments: [{ id: 'img-1', contentType: 'image/png' }] },
    });
    await flush();
    expect(cfg.onInbound.mock.calls[0][2].content.text).toBe(`look\n[Image: ${join(dataDir, 'attachments', 'img-1')}]`);
    await adapter.teardown();
  });

  it('handles Note to Self via `destination`, ignoring blank text, destination-less syncs, and our own echoes', async () => {
    const { cfg, adapter } = await connected();
    push({ syncMessage: { sentMessage: { destination: ACCOUNT, message: '  ' } } });
    push({ syncMessage: { sentMessage: { destination: ACCOUNT } } });
    push({ syncMessage: { sentMessage: { message: 'sent from my phone' } } });
    await adapter.deliver(ACCOUNT, null, { kind: 'chat', content: 'echo me' });
    push({ syncMessage: { sentMessage: { destination: ACCOUNT, message: 'echo me' } } });
    push({ syncMessage: { sentMessage: { destination: ACCOUNT, message: 'note', quote: { authorName: 'Me' } } } });
    await flush();

    expect(cfg.onInbound).toHaveBeenCalledTimes(1);
    const [platformId, , msg] = cfg.onInbound.mock.calls[0];
    expect(platformId).toBe(ACCOUNT);
    expect(msg.content).toMatchObject({ text: 'note', isFromMe: true, replyTo: { sender: 'Me' } });
    await adapter.teardown();
  });

  it('logs instead of crashing when the host rejects an inbound message', async () => {
    const { cfg, adapter } = await connected();
    const err = new Error('router down');
    cfg.onInbound.mockRejectedValueOnce(err);
    push({ sourceNumber: '+15555550123', dataMessage: { message: 'x' } });
    await flush();
    expect(log.error).toHaveBeenCalledWith('Signal: error handling envelope', { err });
    await adapter.teardown();
  });
});

describe('voice notes', () => {
  const voice = (id = 'voice-1') => ({
    sourceNumber: '+15555550123',
    dataMessage: { attachments: [{ id, contentType: 'audio/aac' }] },
  });

  async function receiveVoice() {
    const cfg = mockSetup();
    const adapter = adapterWith();
    await adapter.setup(cfg);
    push(voice());
    // Transcription awaits real I/O and fetch; give it a few turns.
    for (let i = 0; i < 5; i++) await flush();
    await adapter.teardown();
    return cfg.onInbound.mock.calls[0][2].content.text as string;
  }

  const writeVoice = () => writeFileSync(join(dataDir, 'attachments', 'voice-1'), 'aac-bytes');

  it('reports a missing attachment file', async () => {
    expect(await receiveVoice()).toBe('[Voice Message - file not found]');
    expect(log.warn).toHaveBeenCalledWith('Signal: voice attachment file not found', {
      id: 'voice-1',
      path: join(dataDir, 'attachments', 'voice-1'),
    });
  });

  it('uses the placeholder when no transcription backend is configured', async () => {
    writeVoice();
    vi.stubEnv('WHISPER_BIN', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(await receiveVoice()).toBe('[Voice Message]');
  });

  it('transcribes with local whisper.cpp, strips timestamps, and removes its temp files', async () => {
    writeVoice();
    vi.stubEnv('WHISPER_BIN', '/usr/bin/whisper');
    vi.stubEnv('WHISPER_MODEL', '/models/x.bin');
    const wav = join(dataDir, 'attachments', 'voice-1.wav');
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.startsWith('ffmpeg')) writeFileSync(wav, '');
      else writeFileSync(`${wav}.txt`, '');
      return '[00:00:00.000 --> 00:00:02.000] hello there\n';
    }) as unknown as typeof execSync);

    expect(await receiveVoice()).toBe('[Voice: hello there]');
    expect(vi.mocked(execSync).mock.calls[1][0]).toContain('-m "/models/x.bin"');
    expect(existsSync(wav)).toBe(false);
    expect(existsSync(`${wav}.txt`)).toBe(false);
  });

  it('defaults the whisper model, tolerates cleanup failure, and falls through on an empty transcript', async () => {
    writeVoice();
    vi.stubEnv('WHISPER_BIN', '/usr/bin/whisper');
    vi.stubEnv('WHISPER_MODEL', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.mocked(execSync).mockImplementation((() => '[BLANK_AUDIO]\n') as unknown as typeof execSync);

    expect(await receiveVoice()).toBe('[Voice Message]');
    expect(vi.mocked(execSync).mock.calls[1][0]).toContain('/.local/share/whisper/models/ggml-base.en.bin');
  });

  it('falls back to the OpenAI API when local whisper fails', async () => {
    writeVoice();
    vi.stubEnv('WHISPER_BIN', '/usr/bin/whisper');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    vi.mocked(execSync).mockImplementation(() => {
      throw new Error('ffmpeg missing');
    });
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ text: ' from api ' }) }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await receiveVoice()).toBe('[Voice: from api]');
    expect(log.debug).toHaveBeenCalledWith(
      'Signal: local whisper transcription failed, trying OpenAI',
      expect.any(Object),
    );
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-test');
  });

  it.each([
    ['a non-OK response', async () => ({ ok: false })],
    ['an empty transcript', async () => ({ ok: true, json: async () => ({}) })],
    [
      'a network failure',
      async () => {
        throw new Error('offline');
      },
    ],
  ])('uses the placeholder after %s from OpenAI', async (_label, impl) => {
    writeVoice();
    vi.stubEnv('WHISPER_BIN', '');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    vi.stubGlobal('fetch', vi.fn(impl));
    expect(await receiveVoice()).toBe('[Voice Message]');
  });
});

describe('outbound edge cases', () => {
  it('omits the account parameter when none is configured', async () => {
    const adapter = adapterWith({ account: '' });
    await adapter.setup(mockSetup());
    await adapter.deliver('+15555550123', null, {
      kind: 'chat',
      content: { text: 'hi' },
      files: [{ filename: 'a.txt', data: Buffer.from('a') }],
    });
    await adapter.setTyping!('+15555550123', null);
    for (const call of [...rpcCalls('send'), ...rpcCalls('sendTyping')]) {
      expect(call.params).not.toHaveProperty('account');
    }
    await adapter.teardown();
  });

  it('sends nothing for content without text or files', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    await adapter.deliver('+15555550123', null, { kind: 'chat', content: undefined });
    await adapter.deliver('+15555550123', null, { kind: 'chat', content: { other: 1 } });
    expect(rpcCalls('send')).toHaveLength(0);
    await adapter.teardown();
  });

  it('still sends whitespace-only text (not remembered as an echo)', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    await adapter.deliver('+15555550123', null, { kind: 'chat', content: '   ' });
    expect(rpcCalls('send')).toHaveLength(1);
    await adapter.teardown();
  });

  it('splits long text on newlines when possible', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    await adapter.deliver('+15555550123', null, { kind: 'chat', content: `${'a'.repeat(3000)}\n${'b'.repeat(3000)}` });
    expect(rpcCalls('send').map((c) => c.params.message)).toEqual(['a'.repeat(3000), 'b'.repeat(3000)]);
    await adapter.teardown();
  });

  it('refuses attachments before connecting', async () => {
    await expect(
      adapterWith().deliver('+15555550123', null, {
        kind: 'chat',
        content: undefined,
        files: [{ filename: 'a.txt', data: Buffer.from('a') }],
      }),
    ).rejects.toThrow('Signal channel is not connected');
  });

  it('propagates attachment send failures and still cleans up, even if a temp file is already gone', async () => {
    const adapter = adapterWith();
    await adapter.setup(mockSetup());
    let paths: string[] = [];
    net.responder = (req, sock) => {
      if (req.method !== 'send') return false;
      paths = req.params.attachments as string[];
      unlinkSync(paths[0]); // e.g. signal-cli consumed it
      process.nextTick(() =>
        sock.emit('data', Buffer.from(JSON.stringify({ id: req.id, error: { message: 'too large' } }) + '\n')),
      );
      return true;
    };
    await expect(
      adapter.deliver('+15555550123', null, {
        kind: 'chat',
        content: undefined,
        files: [
          { filename: 'a.txt', data: Buffer.from('a') },
          { filename: 'b.txt', data: Buffer.from('b') },
        ],
      }),
    ).rejects.toThrow('too large');
    expect(paths).toHaveLength(2);
    expect(paths.some(existsSync)).toBe(false);
    expect(log.error).toHaveBeenCalledWith('Signal: attachment send failed', expect.objectContaining({ count: 2 }));
    await adapter.teardown();
  });

  it('makes typing best-effort: no-op before connecting, logged on failure', async () => {
    const adapter = adapterWith();
    await adapter.setTyping!('+15555550123', null);
    expect(createConnection).not.toHaveBeenCalled();

    await adapter.setup(mockSetup());
    net.responder = (req, sock) => {
      process.nextTick(() =>
        sock.emit('data', Buffer.from(JSON.stringify({ id: req.id, error: { message: 'nope' } }) + '\n')),
      );
      return true;
    };
    await adapter.setTyping!('+15555550123', null);
    expect(log.debug).toHaveBeenCalledWith('Signal: typing indicator failed', expect.any(Object));
    await adapter.teardown();
  });
});

describe('echo cache expiry', () => {
  it('treats a matching inbound message as real once the 10s echo window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const cfg = mockSetup();
    const adapter = adapterWith();
    await adapter.setup(cfg);

    await adapter.deliver('+15555550123', null, { kind: 'chat', content: 'old' });
    vi.setSystemTime(Date.now() + 11_000);
    // Sending again sweeps expired entries; 'old' was already swept here...
    await adapter.deliver('+15555550123', null, { kind: 'chat', content: 'new' });
    await adapter.deliver('+15555550124', null, { kind: 'chat', content: 'stale' });
    vi.setSystemTime(Date.now() + 11_000);
    // ...and 'stale' expires without a sweep, so the lookup path drops it.
    push({ sourceNumber: '+15555550123', dataMessage: { message: 'old' } });
    push({ sourceNumber: '+15555550124', dataMessage: { message: 'stale' } });
    await flush();

    expect(cfg.onInbound.mock.calls.map((c) => c[2].content.text)).toEqual(['old', 'stale']);
    await adapter.teardown();
  });
});

describe('registration factory', () => {
  it('declares the channel defaults', () => {
    expect(registration.defaults?.group.engageMode).toBe('mention');
  });

  it('skips the channel when no account is configured', async () => {
    vi.stubEnv('SIGNAL_ACCOUNT', '');
    expect(await registration.factory()).toBeNull();
    expect(log.debug).toHaveBeenCalledWith('Signal: SIGNAL_ACCOUNT not set, skipping channel');
  });

  it('skips the channel when the default signal-cli is not on PATH', async () => {
    vi.stubEnv('SIGNAL_ACCOUNT', ACCOUNT);
    vi.stubEnv('SIGNAL_CLI_PATH', '');
    vi.stubEnv('SIGNAL_MANAGE_DAEMON', '');
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw new Error('not found');
    });
    expect(await registration.factory()).toBeNull();
    expect(execFileSync).toHaveBeenCalledWith('which', ['signal-cli'], { stdio: 'ignore' });
  });

  it('uses defaults when only the account is configured (from .env)', async () => {
    for (const k of [
      'SIGNAL_ACCOUNT',
      'SIGNAL_TCP_HOST',
      'SIGNAL_TCP_PORT',
      'SIGNAL_CLI_PATH',
      'SIGNAL_MANAGE_DAEMON',
      'SIGNAL_DATA_DIR',
    ])
      vi.stubEnv(k, '');
    vi.mocked(readEnvFile).mockReturnValueOnce({ SIGNAL_ACCOUNT: ACCOUNT });
    const child = fakeChild();
    const adapter = (await registration.factory())!;
    await adapter.setup(mockSetup());

    expect(vi.mocked(spawn).mock.calls[0][0]).toBe('signal-cli');
    expect(vi.mocked(createConnection).mock.calls[0].slice(0, 2)).toEqual([7583, '127.0.0.1']);
    expect(readFileSync(join(DATA_DIR, 'signal-cli.pid'), 'utf-8')).toBe('4242\n');
    await adapter.teardown();
    expect(child.kill).toHaveBeenCalled();
    expect(existsSync(join(DATA_DIR, 'signal-cli.pid'))).toBe(false);
  });

  it('reads overrides from .env and lets process env win over them', async () => {
    vi.stubEnv('SIGNAL_ACCOUNT', '');
    vi.stubEnv('SIGNAL_TCP_HOST', '10.0.0.9');
    vi.stubEnv('SIGNAL_TCP_PORT', '');
    vi.stubEnv('SIGNAL_CLI_PATH', '');
    vi.stubEnv('SIGNAL_MANAGE_DAEMON', '');
    vi.stubEnv('SIGNAL_DATA_DIR', '');
    vi.mocked(readEnvFile).mockReturnValueOnce({
      SIGNAL_ACCOUNT: ACCOUNT,
      SIGNAL_TCP_HOST: 'ignored-host',
      SIGNAL_TCP_PORT: '7600',
      SIGNAL_CLI_PATH: '/custom/signal-cli',
      SIGNAL_MANAGE_DAEMON: 'false',
      SIGNAL_DATA_DIR: dataDir,
    });
    const cfg = mockSetup();
    const adapter = (await registration.factory())!;
    await adapter.setup(cfg);

    expect(spawn).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(vi.mocked(createConnection).mock.calls[0].slice(0, 2)).toEqual([7600, '10.0.0.9']);
    push({ sourceNumber: '+15555550123', dataMessage: { attachments: [{ id: 'v', contentType: 'audio/aac' }] } });
    await flush();
    expect(log.warn).toHaveBeenCalledWith('Signal: voice attachment file not found', {
      id: 'v',
      path: join(dataDir, 'attachments', 'v'),
    });
    await adapter.teardown();
  });

  it('takes every setting from the process environment', async () => {
    vi.stubEnv('SIGNAL_ACCOUNT', ACCOUNT);
    vi.stubEnv('SIGNAL_TCP_HOST', '10.0.0.5');
    vi.stubEnv('SIGNAL_TCP_PORT', '7599');
    vi.stubEnv('SIGNAL_CLI_PATH', '/env/signal-cli');
    vi.stubEnv('SIGNAL_MANAGE_DAEMON', 'true');
    vi.stubEnv('SIGNAL_DATA_DIR', dataDir);
    fakeChild();
    const adapter = (await registration.factory())!;
    await adapter.setup(mockSetup());
    expect(vi.mocked(spawn).mock.calls[0][0]).toBe('/env/signal-cli');
    expect(vi.mocked(spawn).mock.calls[0][1]).toContain('10.0.0.5:7599');
    await adapter.teardown();
  });
});
