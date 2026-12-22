import { test, describe } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { BrowserEngine, BrowserAlreadyRunningError } from '../../dist/engine/browser.js';

const lifecycleModule = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/engine/lifecycle.js');

describe('second launch', () => {
  // Pretend a browser is running without starting one.
  function runningEngine() {
    const engine = new BrowserEngine();
    let closed = 0;
    (engine as any).process = { pid: 1 };
    (engine as any).activeBrowser = 'brave';
    engine.close = async () => {
      closed++;
      (engine as any).process = null;
      (engine as any).activeBrowser = null;
    };
    return { engine, closed: () => closed };
  }

  test('is refused, and the running browser is left alone', async () => {
    const { engine, closed } = runningEngine();
    await assert.rejects(engine.launch({ browser: 'brave' }), (err: any) => {
      assert.ok(err instanceof BrowserAlreadyRunningError);
      assert.match(err.message, /brave session is already running/);
      return true;
    });
    assert.strictEqual(closed(), 0, 'a refused start must not close the running browser');
    assert.strictEqual(engine.isActive, true);
  });

  test('with restart, closes the running browser before launching', async () => {
    const { engine, closed } = runningEngine();
    const order: string[] = [];
    const realClose = engine.close;
    engine.close = async () => { order.push('close'); await realClose(); };
    (engine as any).doLaunch = async () => { order.push('launch'); };
    await engine.launch({ browser: 'brave', restart: true });
    assert.deepStrictEqual(order, ['close', 'launch']);
    assert.strictEqual(closed(), 1);
  });

  test('is refused while a launch is still in progress, even with restart', async () => {
    const engine = new BrowserEngine();
    let release: () => void = () => {};
    (engine as any).doLaunch = () => new Promise<void>((r) => { release = r; });
    const first = engine.launch({ browser: 'brave' });
    await assert.rejects(engine.launch({ browser: 'brave', restart: true }), BrowserAlreadyRunningError);
    release();
    await first;
  });

  test('a new launch starts with empty logs and network events', async () => {
    const engine = new BrowserEngine();
    engine.capture.onCDP('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'old' }] });
    engine.capture.onCDP('Network.requestWillBeSent', { requestId: '1', request: { method: 'GET', url: 'old' } });
    assert.strictEqual(engine.getLogs().length, 1);
    (engine as any).doLaunch = async () => {};
    await engine.launch({ browser: 'brave' });
    assert.deepStrictEqual([engine.getLogs(), engine.getNetwork()], [[], []]);
  });
});

describe('installShutdownHandlers', () => {
  // Run a child that installs the handlers with a cleanup that writes a marker file.
  async function runChild(trigger: (child: ReturnType<typeof spawn>) => void, extra = '') {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-test-lifecycle-'));
    const marker = path.join(dir, 'cleaned');
    const script = `
      import { installShutdownHandlers } from ${JSON.stringify(lifecycleModule)};
      import { writeFileSync } from 'node:fs';
      installShutdownHandlers({
        cleanup: async () => { await new Promise(r => setTimeout(r, 50)); writeFileSync(${JSON.stringify(marker)}, 'yes'); },
        watchStdin: true,
        log: () => {}
      });
      process.stdin.on('data', () => {}); // like the MCP stdio transport, which reads stdin
      setInterval(() => {}, 1000);
      process.stdout.write('ready\\n');
      ${extra}
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    await new Promise<void>((r) => child.stdout!.once('data', () => r()));
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    trigger(child);
    const code = await exited;
    const cleaned = await fs.readFile(marker, 'utf-8').then(() => true, () => false);
    await fs.rm(dir, { recursive: true, force: true });
    return { code, cleaned };
  }

  test('cleans up and exits 0 when stdin ends (MCP client disconnect)', async () => {
    assert.deepStrictEqual(await runChild((c) => c.stdin!.end()), { code: 0, cleaned: true });
  });

  test('cleans up and exits 143 on SIGTERM', async () => {
    assert.deepStrictEqual(await runChild((c) => c.kill('SIGTERM')), { code: 143, cleaned: true });
  });

  test('cleans up and exits 130 on SIGINT', async () => {
    assert.deepStrictEqual(await runChild((c) => c.kill('SIGINT')), { code: 130, cleaned: true });
  });

  test('cleans up and exits 1 on an uncaught exception', async () => {
    const res = await runChild(() => {}, `setTimeout(() => { throw new Error('boom'); }, 20);`);
    assert.deepStrictEqual(res, { code: 1, cleaned: true });
  });
});
