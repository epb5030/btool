import { describe, test } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { BrowserEngine } from '../../dist/engine/browser.js';

/** An engine "running" a stand-in browser process, with a fake CDP client. */
function runningEngine() {
  const engine = new BrowserEngine();
  const child = spawn('sleep', ['30'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const client: any = { closed: false, close() { this.closed = true; } };
  const lost: string[] = [];
  Object.assign(engine as any, { process: child, cdp: client, activeBrowser: 'brave', debugPort: 9222 });
  engine.onBrowserLost = (reason) => lost.push(reason);
  (engine as any).watchBrowser(child, 'brave');
  return { engine, child, client, lost };
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe('browser that goes away after startup (#33)', () => {
  test('the process exiting ends the session and later commands say why', async () => {
    const { engine, child, client, lost } = runningEngine();
    child.kill('SIGKILL');
    await once(child, 'exit');
    await settle();
    assert.deepStrictEqual(lost, ['brave exited (signal SIGKILL)']);
    assert.strictEqual(engine.isActive, false);
    assert.strictEqual(engine.activeBrowser, null);
    assert.strictEqual(client.closed, true);
    assert.strictEqual(engine.lostReason, 'brave exited (signal SIGKILL)');
    await assert.rejects(engine.navigate('about:blank'), /No active browser connection: brave exited \(signal SIGKILL\)\. Start it again/);
  });

  test('the debugging connection dropping ends the session and stops the process', async () => {
    const { engine, child, client, lost } = runningEngine();
    const exited = once(child, 'exit');
    client.onClose();
    await exited;
    await settle();
    assert.deepStrictEqual(lost, ['brave closed its debugging connection']);
    assert.strictEqual(engine.isActive, false);
  });

  test('stop is not reported as a loss', async () => {
    const { engine, lost } = runningEngine();
    await engine.close();
    await settle();
    assert.deepStrictEqual(lost, []);
    assert.strictEqual(engine.lostReason, null);
    await assert.rejects(engine.navigate('about:blank'), /^Error: No active browser connection$/);
  });
});
