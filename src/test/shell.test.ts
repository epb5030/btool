import { test, describe } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { execSync } from 'node:child_process';
import { ShellRunner } from '../../dist/engine/shell.js';
import { DaemonServer } from '../../dist/daemon/server.js';

describe('ShellRunner', () => {
  test('runs in the given cwd', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-test-cwd-'));
    try {
      const res = await ShellRunner.run('pwd', { cwd: dir });
      assert.strictEqual(await fs.realpath(res.stdout), await fs.realpath(dir));
      assert.strictEqual(res.exitCode, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('still accepts a cwd string (old signature)', async () => {
    const res = await ShellRunner.run('pwd', '/');
    assert.strictEqual(res.stdout, '/');
  });

  test('passes through exit codes and stderr', async () => {
    const res = await ShellRunner.run('echo out; echo err >&2; exit 7');
    assert.deepStrictEqual([res.stdout, res.stderr, res.exitCode], ['out', 'err', 7]);
  });

  test('rejects a missing working directory', async () => {
    await assert.rejects(ShellRunner.run('pwd', { cwd: '/definitely/not/here' }), /Working directory does not exist/);
  });

  test('timeout kills the whole pipeline and reports 124', async () => {
    // A unique duration lets us find this exact `sleep` in the process list afterwards.
    const duration = `30.${Math.floor(Math.random() * 1e6)}`;
    const start = Date.now();
    const res = await ShellRunner.run(`sleep ${duration} | cat`, { timeoutMs: 300 });
    assert.ok(Date.now() - start < 5000, 'should return soon after the timeout');
    assert.strictEqual(res.exitCode, 124);
    assert.strictEqual(res.timedOut, true);
    assert.match(res.stderr, /timed out after 300ms/);
    // No part of the pipeline should survive.
    await new Promise((r) => setTimeout(r, 100));
    const procs = execSync('ps -eo args').toString().split('\n');
    assert.deepStrictEqual(procs.filter((l) => l.startsWith(`sleep ${duration}`)), []);
  });

  test('a command killed by a signal gets 128 + signal number', async () => {
    const res = await ShellRunner.run('kill -TERM $$');
    assert.strictEqual(res.exitCode, 128 + os.constants.signals.SIGTERM);
    assert.strictEqual(res.signal, 'SIGTERM');
  });

  test('a background process the command started does not hold exec open', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-bg-'));
    const pidFile = path.join(dir, 'pid');
    try {
      const start = Date.now();
      const res = await ShellRunner.run(`sleep 30 & echo $! > ${pidFile}; echo started; echo oops >&2`);
      assert.ok(Date.now() - start < 3000, `took ${Date.now() - start}ms`);
      assert.strictEqual(res.stdout, 'started');
      assert.strictEqual(res.stderr, 'oops');
      assert.strictEqual(res.exitCode, 0);
      // It keeps running, as it would after a terminal command.
      const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      assert.doesNotThrow(() => process.kill(pid, 0));
      process.kill(pid, 'SIGKILL');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a background process that writes after exec returns is not killed by a closed pipe', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-bg-'));
    const alive = path.join(dir, 'alive');
    try {
      const res = await ShellRunner.run(`(sleep 0.5; echo late; echo late >&2; touch ${alive}) & echo started`);
      assert.strictEqual(res.stdout, 'started');
      await new Promise((r) => setTimeout(r, 1500));
      await fs.stat(alive); // throws if the write killed it (SIGPIPE)
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('output written just before the shell exits is still collected', async () => {
    const res = await ShellRunner.run('seq 1 20000');
    assert.strictEqual(res.stdout.split('\n').length, 20000);
  });

  test('output past maxBuffer is truncated, not an error', async () => {
    const res = await ShellRunner.run('head -c 5000 /dev/zero | tr "\\\\0" a', { maxBuffer: 100 });
    assert.strictEqual(res.exitCode, 0);
    assert.strictEqual(res.stdout.length, 100);
    assert.strictEqual(res.truncated, true);
  });
});

describe('daemon request handling', () => {
  function serverWithEngine(engine: Record<string, any>) {
    const server = new DaemonServer();
    // No dialog open, none opening.
    (server as any).engine = { blockingDialog: () => undefined, nextDialog: () => ({ promise: new Promise(() => {}), cancel() {} }), ...engine };
    return (req: any) => server.handle(req);
  }

  test('screenshot: no file when returned inline without a path; otherwise saved (#38)', async () => {
    const calls: any[] = [];
    const handle = serverWithEngine({ captureScreenshot: async (...a: any[]) => { calls.push(a); return { base64: 'AA==', width: 1, height: 1 }; } });
    await handle({ action: 'screenshot', payload: { includeData: true } });
    await handle({ action: 'screenshot', payload: { includeData: true, path: '/x/a.png' } });
    await handle({ action: 'screenshot', payload: {} });
    assert.deepStrictEqual(calls.map(([p, o]) => [p, o.save]), [[undefined, false], ['/x/a.png', true], [undefined, true]]);
  });

  test('click passes waitForMs through to the engine', async () => {
    const calls: any[] = [];
    const handle = serverWithEngine({ click: async (...a: any[]) => { calls.push(a); } });
    const res = await handle({ action: 'click', payload: { selector: '#b', waitForMs: 1500, clickCount: 2, method: 'js' } });
    assert.strictEqual(res.success, true);
    assert.deepStrictEqual(calls, [['#b', 1500, { method: 'js', button: undefined, clickCount: 2, force: undefined }]]);
  });

  test('click without waitForMs waits 0', async () => {
    const calls: any[] = [];
    const handle = serverWithEngine({ click: async (...a: any[]) => { calls.push(a); } });
    await handle({ action: 'click', payload: { selector: '#b' } });
    assert.deepStrictEqual(calls.map((c) => c.slice(0, 2)), [['#b', 0]]);
  });

  test('exec runs in the cwd from the request, not the daemon\'s', async () => {
    const handle = serverWithEngine({});
    const res = await handle({ action: 'exec', payload: { command: 'pwd', cwd: '/' } });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.data.stdout, '/');
  });

  test('exec honours timeoutMs', async () => {
    const handle = serverWithEngine({});
    const res = await handle({ action: 'exec', payload: { command: 'sleep 10', timeoutMs: 200 } });
    assert.strictEqual(res.data.exitCode, 124);
  });
});

describe('browser binary override (#39)', () => {
  test('an explicit binary must be executable; none means the usual lookup', async () => {
    const { BrowserEngine } = await import('../../dist/engine/browser.js');
    assert.strictEqual(BrowserEngine.binaryFor('brave', process.execPath), process.execPath);
    assert.throws(() => BrowserEngine.binaryFor('brave', '/no/such/browser'), /\/no\/such\/browser \(from --binary or BTOOL_BINARY\) is not an executable/);
    assert.throws(() => BrowserEngine.binaryFor('opera' as any, process.execPath), /Unknown browser 'opera'/);
  });
});
