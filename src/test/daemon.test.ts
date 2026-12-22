import { describe, test, before, after, afterEach } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { DaemonClient, probeDaemon } from '../../dist/daemon/client.js';
import { DaemonServer } from '../../dist/daemon/server.js';
import { logPath, socketPath } from '../../dist/daemon/paths.js';

// Each test gets its own socket and log, so a real daemon (and the user's ~/.btool.sock) is never touched.
let dir: string;
const saved = { socket: process.env.BTOOL_SOCKET, log: process.env.BTOOL_LOG };

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btool-daemontest-'));
});

after(() => {
  for (const [k, v] of Object.entries({ BTOOL_SOCKET: saved.socket, BTOOL_LOG: saved.log })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

let n = 0;
function useFreshPaths(): { socket: string; log: string } {
  n++;
  const socket = path.join(dir, `d${n}.sock`);
  const log = path.join(dir, `logs${n}`, 'daemon.log');
  process.env.BTOOL_SOCKET = socket;
  process.env.BTOOL_LOG = log;
  return { socket, log };
}

/** Stop whatever daemon the test started, if it is still up. */
afterEach(async () => {
  if ((await DaemonClient.probe()) === 'running') {
    await DaemonClient.send({ action: 'stop' });
    for (let i = 0; i < 50 && fs.existsSync(socketPath()); i++) await new Promise((r) => setTimeout(r, 50));
  }
});

/** A socket file with nothing listening: what a SIGKILLed daemon leaves behind. */
async function makeStaleSocket(socket: string): Promise<void> {
  const child = spawn(process.execPath, ['-e', `
    require('net').createServer().listen(${JSON.stringify(socket)}, () => process.stdout.write('up'));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve) => child.stdout!.once('data', () => resolve()));
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  assert.ok(fs.existsSync(socket), 'socket file should survive SIGKILL');
}

describe('daemon paths', () => {
  test('BTOOL_SOCKET and BTOOL_LOG override the defaults', () => {
    assert.strictEqual(socketPath({ BTOOL_SOCKET: '/x/y.sock' }), '/x/y.sock');
    assert.strictEqual(socketPath({}), path.join(os.homedir(), '.btool.sock'));
    assert.strictEqual(logPath({ BTOOL_LOG: '/l/d.log' }), '/l/d.log');
  });

  test('the log follows XDG_STATE_HOME, else ~/.local/state', () => {
    assert.strictEqual(logPath({ XDG_STATE_HOME: '/state' }), '/state/btool/daemon.log');
    assert.strictEqual(logPath({}), path.join(os.homedir(), '.local', 'state', 'btool', 'daemon.log'));
    // The XDG spec says to ignore relative paths.
    assert.strictEqual(logPath({ XDG_STATE_HOME: 'rel' }), path.join(os.homedir(), '.local', 'state', 'btool', 'daemon.log'));
  });
});

describe('probeDaemon', () => {
  test('absent, stale and running', async () => {
    const { socket } = useFreshPaths();
    assert.strictEqual(await probeDaemon(socket), 'absent');
    await makeStaleSocket(socket);
    assert.strictEqual(await probeDaemon(socket), 'stale');
    fs.unlinkSync(socket);

    const server = new DaemonServer({ socket });
    await server.start();
    try {
      assert.strictEqual(await probeDaemon(socket), 'running');
    } finally {
      await server.cleanup();
    }
    assert.strictEqual(await probeDaemon(socket), 'absent');
  });
});

describe('daemon socket', () => {
  test('is 0600 whatever the umask', async () => {
    const { socket } = useFreshPaths();
    const previous = process.umask(0);
    const server = new DaemonServer({ socket });
    try {
      await server.start();
      assert.strictEqual(fs.statSync(socket).mode & 0o777, 0o600);
      // The umask is restored once the socket exists.
      assert.strictEqual(process.umask(), 0);
    } finally {
      process.umask(previous);
      await server.cleanup();
    }
  });

  test('a second server will not take over a live daemon\'s socket', async () => {
    const { socket } = useFreshPaths();
    const first = new DaemonServer({ socket });
    await first.start();
    try {
      await assert.rejects(new DaemonServer({ socket }).start(), /already listening/);
      assert.strictEqual(await probeDaemon(socket), 'running');
    } finally {
      await first.cleanup();
    }
  });

  test('a server replaces a stale socket', async () => {
    const { socket } = useFreshPaths();
    await makeStaleSocket(socket);
    const server = new DaemonServer({ socket });
    try {
      await server.start();
      assert.strictEqual(await probeDaemon(socket), 'running');
    } finally {
      await server.cleanup();
    }
  });
});

describe('DaemonClient.ensureRunning', () => {
  test('spawns a daemon that logs to its log file, and reuses it the second time', async () => {
    const { socket, log } = useFreshPaths();
    const first = await DaemonClient.ensureRunning({ sweep: false });
    assert.deepStrictEqual(first, { spawned: true });
    assert.deepStrictEqual(await DaemonClient.ensureRunning({ sweep: false }), { spawned: false });

    const status = await DaemonClient.send({ action: 'status' });
    assert.strictEqual(status.success, true);
    assert.strictEqual(status.data.socket, socket);
    assert.strictEqual(fs.statSync(socket).mode & 0o777, 0o600);

    const res = await DaemonClient.send({ action: 'exec', payload: { command: 'echo hi', cwd: '/' } }, 0);
    assert.strictEqual(res.data.stdout, 'hi');

    const text = fs.readFileSync(log, 'utf8');
    assert.match(text, /listening on /);
    assert.match(text, /exec ok/);
    assert.doesNotMatch(text, /echo hi/, 'request payloads (commands) are not logged');
    assert.strictEqual(fs.statSync(log).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.dirname(log)).mode & 0o777, 0o700);
  });

  test('recovers from a stale socket in one call', async () => {
    const { socket } = useFreshPaths();
    await makeStaleSocket(socket);
    const messages: string[] = [];
    const res = await DaemonClient.ensureRunning({ log: (m) => messages.push(m), sweep: false });
    assert.strictEqual(res.spawned, true);
    assert.ok(messages.some((m) => /stale daemon socket/.test(m)), messages.join('\n'));
    assert.strictEqual(await probeDaemon(socket), 'running');
  });

  test('a daemon that dies at startup is reported with its log', async () => {
    useFreshPaths();
    // A socket path in a directory that doesn't exist: listen() fails.
    process.env.BTOOL_SOCKET = path.join(dir, 'missing-dir', 'x.sock');
    await assert.rejects(DaemonClient.ensureRunning({ sweep: false }), (err: Error) => {
      assert.match(err.message, /exited during startup/);
      assert.match(err.message, /listen E[A-Z]+/, "the log tail shows why");
      return true;
    });
  });

  test('send() to a stale socket removes it and says so', async () => {
    const { socket } = useFreshPaths();
    await makeStaleSocket(socket);
    await assert.rejects(DaemonClient.send({ action: 'status' }), /stale socket, now removed/);
    assert.strictEqual(fs.existsSync(socket), false);
  });
});
