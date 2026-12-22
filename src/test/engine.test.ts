import { test, describe } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { BrowserEngine, describeBiDiException, describeCDPException } from '../../dist/engine/browser.js';

// Stub a connected protocol client so evaluate() can be tested without a browser.
function engineWithBiDi(response: any): BrowserEngine {
  const engine = new BrowserEngine();
  (engine as any).bidi = { send: async () => response };
  (engine as any).currentContextId = 'ctx-1';
  return engine;
}

function engineWithCDP(response: any): BrowserEngine {
  const engine = new BrowserEngine();
  (engine as any).cdp = { send: async () => response };
  return engine;
}

describe('evaluate error handling', () => {
  test('BiDi exception result is thrown, not returned as undefined', async () => {
    const engine = engineWithBiDi({
      type: 'exception',
      exceptionDetails: { text: 'Error: Element not found: #nope', exception: { type: 'error' } },
      realm: 'r'
    });
    await assert.rejects(engine.evaluate('x'), /Page script error: Error: Element not found: #nope/);
  });

  test('BiDi click on a missing element rejects', async () => {
    const engine = engineWithBiDi({ type: 'exception', exceptionDetails: { text: 'Error: Element not found: #nope' } });
    await assert.rejects(engine.click('#nope'), /Element not found/);
  });

  test('BiDi success result is deserialized', async () => {
    const engine = engineWithBiDi({
      type: 'success',
      result: { type: 'object', value: [['a', { type: 'number', value: 1 }]] },
      realm: 'r'
    });
    assert.deepStrictEqual(await engine.evaluate('x'), { a: 1 });
  });

  test('CDP exceptionDetails is thrown', async () => {
    const engine = engineWithCDP({
      result: { type: 'object', subtype: 'error' },
      exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom\n    at <anonymous>:1:7' } }
    });
    await assert.rejects(engine.evaluate('x'), /Page script error: Error: boom$/);
  });

  test('CDP value result is returned', async () => {
    const engine = engineWithCDP({ result: { type: 'number', value: 2 } });
    assert.strictEqual(await engine.evaluate('1+1'), 2);
  });

  test('exception descriptions fall back sensibly', () => {
    assert.strictEqual(describeBiDiException({ exception: { type: 'string', value: 'thrown string' } }), 'thrown string');
    assert.strictEqual(describeCDPException({ exception: { type: 'string', value: 'thrown string' } }), 'thrown string');
    assert.strictEqual(describeCDPException({ text: 'Uncaught' }), 'Uncaught');
  });
});

describe('normalizeUrl', () => {
  const cases: Array<[string, string]> = [
    ['example.com', 'https://example.com'],
    ['http://example.com', 'http://example.com'],
    ['about:blank', 'about:blank'],
    ['data:text/html,<p>x</p>', 'data:text/html,<p>x</p>'],
    ['file:///tmp/x.html', 'file:///tmp/x.html'],
    ['localhost:3000/app', 'http://localhost:3000/app'],
    ['example.com:8080/x', 'https://example.com:8080/x']
  ];
  for (const [input, expected] of cases) {
    test(`${input} -> ${expected}`, () => {
      assert.strictEqual(BrowserEngine.normalizeUrl(input), expected);
    });
  }
});

describe('findBinary', () => {
  test('rejects an unknown browser with a clear message', () => {
    assert.throws(() => BrowserEngine.findBinary('chrome' as any), /Unknown browser 'chrome'/);
  });

  test('resolves bare names on PATH and absolute candidates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-bin-test-'));
    const savedPath = process.env.PATH;
    try {
      const bin = path.join(dir, 'brave-browser');
      await fs.writeFile(bin, '#!/bin/sh\n', { mode: 0o755 });
      process.env.PATH = dir;
      assert.strictEqual(BrowserEngine.findBinary('brave'), bin);

      process.env.PATH = '';
      assert.throws(() => BrowserEngine.findBinary('brave'), /Could not find a brave executable/);
    } finally {
      process.env.PATH = savedPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('debugging port', () => {
  test('parseEndpoint reads the URL each browser prints when its remote agent listens', () => {
    assert.strictEqual(
      BrowserEngine.parseEndpoint('brave', 'DevTools listening on ws://127.0.0.1:41235/devtools/browser/ab-12'),
      'ws://127.0.0.1:41235/devtools/browser/ab-12'
    );
    assert.strictEqual(BrowserEngine.parseEndpoint('firefox', 'WebDriver BiDi listening on ws://127.0.0.1:39001'), 'ws://127.0.0.1:39001');
    assert.strictEqual(BrowserEngine.parseEndpoint('zen', '1700000000000\tRemoteAgent\tINFO\tWebDriver BiDi listening on ws://127.0.0.1:5'), 'ws://127.0.0.1:5');
    assert.strictEqual(BrowserEngine.parseEndpoint('brave', 'WebDriver BiDi listening on ws://127.0.0.1:1'), null);
    assert.strictEqual(BrowserEngine.parseEndpoint('firefox', 'some other output'), null);
  });

  test('a fixed port that is already taken is refused before launching anything', async () => {
    const net = await import('node:net');
    const blocker = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => blocker.once('listening', r));
    const port = (blocker.address() as any).port;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-bin-test-'));
    const savedPath = process.env.PATH;
    try {
      // If launch got as far as spawning, this marker would appear.
      await fs.writeFile(path.join(dir, 'brave-browser'), `#!/bin/sh\ntouch ${dir}/spawned\nexit 1\n`, { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
      const engine = new BrowserEngine();
      await assert.rejects(engine.launch({ browser: 'brave', port }), new RegExp(`Port ${port} is already in use`));
      await assert.rejects(fs.access(path.join(dir, 'spawned')));
      assert.strictEqual(engine.isActive, false);
    } finally {
      process.env.PATH = savedPath;
      blocker.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('launch failures', () => {
  test('a browser that exits during startup fails fast with its stderr and cleans up', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-bin-test-'));
    const savedPath = process.env.PATH;
    try {
      await fs.writeFile(path.join(dir, 'brave-browser'), '#!/bin/sh\necho "fatal: profile is locked" >&2\nexit 3\n', { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
      const engine = new BrowserEngine();
      const start = Date.now();
      await assert.rejects(
        engine.launch({ browser: 'brave', port: 9399 }),
        /exited during startup \(exit code 3\)[\s\S]*profile is locked/
      );
      assert.ok(Date.now() - start < 5000, 'should not wait for the port timeout');
      assert.strictEqual(engine.activeBrowser, null);
      assert.strictEqual((engine as any).resolvedProfile, null, 'ephemeral profile should be removed');
    } finally {
      process.env.PATH = savedPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('CDP navigate', () => {
  // A fake CDP client: Page.navigate replies after `replyDelayMs`; `emit` fires events.
  function fakeCdp(navigateResult: any, replyDelayMs = 0) {
    const handlers = new Map<string, Array<(p: any) => void>>();
    return {
      sent: [] as string[],
      on(ev: string, fn: (p: any) => void) { handlers.set(ev, [...(handlers.get(ev) || []), fn]); },
      off(ev: string, fn: (p: any) => void) { handlers.set(ev, (handlers.get(ev) || []).filter((f) => f !== fn)); },
      emit(ev: string, p: any) { for (const fn of handlers.get(ev) || []) fn(p); },
      listeners(ev: string) { return (handlers.get(ev) || []).length; },
      async send(method: string) {
        this.sent.push(method);
        await new Promise((r) => setTimeout(r, replyDelayMs));
        return navigateResult;
      }
    };
  }

  function engineWith(cdp: any): BrowserEngine {
    const engine = new BrowserEngine();
    (engine as any).cdp = cdp;
    return engine;
  }

  test('a load event from an earlier navigation does not end the wait', async () => {
    const cdp = fakeCdp({ frameId: 'f', loaderId: 'new' });
    let done = false;
    const nav = engineWith(cdp).navigate('https://example.com').then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 10));
    cdp.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'old' });
    cdp.emit('Page.lifecycleEvent', { name: 'DOMContentLoaded', loaderId: 'new' });
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(done, false, 'must keep waiting for the load event of this navigation');
    cdp.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'new' });
    await nav;
    assert.strictEqual(done, true);
    assert.strictEqual(cdp.listeners('Page.lifecycleEvent'), 0, 'listener is removed');
  });

  test('a load that arrives before the Page.navigate reply still counts', async () => {
    const cdp = fakeCdp({ frameId: 'f', loaderId: 'L1' }, 30);
    const nav = engineWith(cdp).navigate('https://example.com');
    await new Promise((r) => setTimeout(r, 5));
    cdp.emit('Page.lifecycleEvent', { name: 'load', loaderId: 'L1' });
    await nav; // would hang (then time out) if the early event were dropped
  });

  test('errorText rejects with the reason', async () => {
    const cdp = fakeCdp({ frameId: 'f', loaderId: 'L1', errorText: 'net::ERR_NAME_NOT_RESOLVED' });
    await assert.rejects(engineWith(cdp).navigate('nope.invalid'), /Navigation to https:\/\/nope\.invalid failed: net::ERR_NAME_NOT_RESOLVED/);
    assert.strictEqual(cdp.listeners('Page.lifecycleEvent'), 0);
  });

  test('a same-document navigation (no loaderId) returns at once', async () => {
    const cdp = fakeCdp({ frameId: 'f' });
    await engineWith(cdp).navigate('https://example.com/#section');
  });
});

describe('fill', () => {
  test('returns what the page script reports and rejects page errors', async () => {
    const ok = engineWithCDP({ result: { type: 'object', value: { kind: 'select', value: 'y' } } });
    assert.deepStrictEqual(await ok.fill('#pick', 'Y'), { kind: 'select', value: 'y' });
    const bad = engineWithCDP({ exceptionDetails: { exception: { description: 'Error: Element is read-only: #ro' } } });
    await assert.rejects(bad.fill('#ro', 'x'), /Element is read-only: #ro/);
  });
});

describe('screenshot', () => {
  // A 3x2 PNG header is enough for the size check; the bytes after it don't matter.
  const png = Buffer.alloc(33);
  png.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
  png.writeUInt32BE(3, 16);
  png.writeUInt32BE(2, 20);
  const box = { x: 10, y: 500, width: 30, height: 20 };

  function recorder(capture: string) {
    const calls: Array<{ method: string; params: any }> = [];
    const send = async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === capture) return { data: png.toString('base64') };
      // evaluate: the element's box, or the document size
      return method === 'script.evaluate'
        ? { type: 'success', result: { type: 'object', value: Object.entries(box).map(([k, v]) => [k, { type: 'number', value: v }]) } }
        : { result: { type: 'object', value: box } };
    };
    return { calls, send };
  }

  async function tmpFile(): Promise<string> {
    return path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'btool-shot-')), 'x.png');
  }

  test('CDP element clip captures beyond the viewport and reports the PNG size', async () => {
    const engine = new BrowserEngine();
    const r = recorder('Page.captureScreenshot');
    (engine as any).cdp = { send: r.send };
    const file = await tmpFile();
    const res = await engine.captureScreenshot(file, { selector: '4' });
    assert.deepStrictEqual({ width: res.width, height: res.height }, { width: 3, height: 2 });
    assert.match(r.calls[0].params.expression, /data-btool-id=\\"4\\"/, 'numeric targets are element IDs');
    assert.deepStrictEqual(r.calls[1].params, { format: 'png', clip: { ...box, scale: 1 }, captureBeyondViewport: true });
    assert.deepStrictEqual(await fs.readFile(file), png);
    await fs.rm(path.dirname(file), { recursive: true });
  });

  test('BiDi full page uses a document-origin box clip', async () => {
    const engine = new BrowserEngine();
    const r = recorder('browsingContext.captureScreenshot');
    (engine as any).bidi = { send: r.send };
    (engine as any).currentContextId = 'ctx';
    const file = await tmpFile();
    await engine.captureScreenshot(file, { fullPage: true });
    assert.deepStrictEqual(r.calls[1].params, { context: 'ctx', origin: 'document', clip: { type: 'box', ...box } });
    await fs.rm(path.dirname(file), { recursive: true });
  });

  test('the viewport is captured without a clip, and fullPage + selector is refused', async () => {
    const engine = new BrowserEngine();
    const r = recorder('Page.captureScreenshot');
    (engine as any).cdp = { send: r.send };
    const file = await tmpFile();
    await engine.captureScreenshot(file);
    assert.deepStrictEqual(r.calls, [{ method: 'Page.captureScreenshot', params: { format: 'png' } }]);
    await assert.rejects(engine.captureScreenshot(file, { fullPage: true, selector: 'p' }), /either fullPage or selector/);
    await fs.rm(path.dirname(file), { recursive: true });
  });

  test('no path: a temporary file in the session dir, removed on close (#38)', async () => {
    const engine = new BrowserEngine();
    (engine as any).cdp = { send: recorder('Page.captureScreenshot').send, close() {} };
    const a = await engine.captureScreenshot();
    const b = await engine.captureScreenshot();
    assert.strictEqual(a.temporary, true);
    assert.match(path.basename(path.dirname(a.path!)), /^btool-shots-/);
    assert.strictEqual(path.dirname(a.path!), path.dirname(b.path!), 'one dir per session');
    assert.deepStrictEqual(await fs.readFile(a.path!), png);
    await engine.close();
    await assert.rejects(fs.stat(path.dirname(a.path!)), { code: 'ENOENT' });
  });

  test('screenshots taken at the same time share one session dir', async () => {
    const engine = new BrowserEngine();
    (engine as any).cdp = { send: recorder('Page.captureScreenshot').send, close() {} };
    const [a, b] = await Promise.all([engine.captureScreenshot(), engine.captureScreenshot()]);
    assert.strictEqual(path.dirname(a.path!), path.dirname(b.path!));
    await engine.close();
    await assert.rejects(fs.stat(path.dirname(a.path!)), { code: 'ENOENT' });
  });

  test('no path and save: false writes nothing and returns the image', async () => {
    const engine = new BrowserEngine();
    (engine as any).cdp = { send: recorder('Page.captureScreenshot').send, close() {} };
    const res = await engine.captureScreenshot(undefined, { save: false });
    assert.deepStrictEqual(res, { base64: png.toString('base64'), width: 3, height: 2 });
    assert.strictEqual((engine as any).shots, null);
  });
});

describe('waitFor', () => {
  /** A CDP engine whose evaluate answers come from `answers` in turn (Errors are thrown). */
  function engineAnswering(answers: any[]): { engine: BrowserEngine; calls: string[] } {
    const engine = new BrowserEngine();
    const calls: string[] = [];
    (engine as any).cdp = {
      send: async (_m: string, p: any) => {
        calls.push(p.expression);
        const a = answers.length > 1 ? answers.shift() : answers[0];
        if (a instanceof Error) throw a;
        return { result: { type: 'object', value: a } };
      }
    };
    return { engine, calls };
  }

  test('needs exactly one condition', async () => {
    const { engine } = engineAnswering([{}]);
    await assert.rejects(engine.waitFor({}, 100), /exactly one of/);
    await assert.rejects(engine.waitFor({ text: 'a', url: 'b' }, 100), /exactly one of/);
  });

  test('keeps polling through a navigation (context destroyed) until the URL matches', async () => {
    const { engine } = engineAnswering([
      { url: 'https://a/login' },
      new Error('Execution context was destroyed'),
      { url: 'https://a/dashboard?x=1' }
    ]);
    const res = await engine.waitFor({ url: '/dashboard' }, 2000, 5);
    assert.strictEqual(res.condition, 'url');
    assert.strictEqual(res.url, 'https://a/dashboard?x=1');
  });

  test('gone, text and element IDs', async () => {
    const gone = engineAnswering([{ met: false }, { met: true }]);
    assert.strictEqual((await gone.engine.waitFor({ gone: '7' }, 2000, 5)).condition, 'gone');
    assert.match(gone.calls[0], /data-btool-id=\\"7\\"/);
    assert.match(gone.calls[0], /met: !el/);
    const text = engineAnswering([{ met: true }]);
    await text.engine.waitFor({ text: 'Welcome "back"' }, 1000);
    assert.match(text.calls[0], /innerText\.includes\("Welcome \\"back\\""\)/);
  });

  test('an invalid selector fails at once instead of polling until the timeout', async () => {
    const { engine } = engineAnswering([{ invalid: 'Invalid selector ##: not valid' }]);
    const start = Date.now();
    await assert.rejects(engine.waitFor({ selector: '##' }, 5000), /Invalid selector ##/);
    assert.ok(Date.now() - start < 1000);
  });

  test('a timeout says what it waited for and the last error', async () => {
    const { engine } = engineAnswering([new Error('Execution context was destroyed')]);
    await assert.rejects(engine.waitFor({ text: 'Done' }, 50, 10), /Timeout after 50ms waiting for text "Done" \(last error: .*context was destroyed/);
    const url = engineAnswering([{ url: 'https://a/' }]);
    await assert.rejects(url.engine.waitFor({ url: '/^https:\\/\\/b/' }, 30, 10), /match \/\^https:\\\/\\\/b\/ \(it is https:\/\/a\/\)/);
  });

  test('network idle waits for in-flight requests to finish, then for the quiet period', async () => {
    const { engine } = engineAnswering([{}]);
    engine.capture.onCDP('Network.requestWillBeSent', { requestId: 'r', request: { method: 'GET', url: 'u' } });
    setTimeout(() => engine.capture.onCDP('Network.loadingFinished', { requestId: 'r' }), 60);
    const start = Date.now();
    await engine.waitFor({ networkIdleMs: 50 }, 2000, 5);
    assert.ok(Date.now() - start >= 105, `waited ${Date.now() - start}ms`);
    engine.capture.onCDP('Network.requestWillBeSent', { requestId: 's', request: { method: 'GET', url: 'u' } });
    await assert.rejects(engine.waitFor({ networkIdleMs: 10 }, 40, 5), /1 requests still in flight/);
  });

  test('urlMatcher: substrings, and /regex/flags', () => {
    assert.strictEqual(BrowserEngine.urlMatcher('/dash')('https://a/dashboard'), true);
    assert.strictEqual(BrowserEngine.urlMatcher('/DASH/i')('https://a/dashboard'), true);
    assert.strictEqual(BrowserEngine.urlMatcher('/^http:/')('https://a/'), false);
    // Not a valid regex: matched as text, not an error.
    assert.strictEqual(BrowserEngine.urlMatcher('/(/')('https://a/(/b'), true);
  });

  test('urlMatcher: a path with lowercase segments is a path, not /regex/flags', () => {
    assert.strictEqual(BrowserEngine.urlMatcher('/account/profile')('https://a/account/profile?x=1'), true);
    assert.strictEqual(BrowserEngine.urlMatcher('/api/v1/users')('https://a/api/v1/users'), true);
    assert.strictEqual(BrowserEngine.urlMatcher('/en/docs')('https://a/fr/docs'), false);
    // Repeated flags aren't flags either.
    assert.strictEqual(BrowserEngine.urlMatcher('/a/ii')('https://x/a/ii'), true);
    // g/y would make test() stateful between polls; they are dropped.
    const g = BrowserEngine.urlMatcher('/dash/g');
    assert.strictEqual(g('https://a/dash'), true);
    assert.strictEqual(g('https://a/dash'), true);
  });

  test('BiDi network idle counts only the current tab and its iframes', async () => {
    const engine = new BrowserEngine();
    (engine as any).bidi = { send: async () => ({ type: 'success', result: { type: 'object', value: [] } }) };
    (engine as any).currentContextId = 'tab2';
    (engine as any).frameParent.set('frame2', 'tab2');
    // A long poll in a background tab never finishes.
    engine.capture.onBiDi('network.beforeRequestSent', { context: 'tab1', request: { request: 'bg', method: 'GET', url: 'poll' }, timestamp: 1 });
    await engine.waitFor({ networkIdleMs: 20 }, 1000, 5);
    // A request in the current tab's iframe does count.
    engine.capture.onBiDi('network.beforeRequestSent', { context: 'frame2', request: { request: 'fr', method: 'GET', url: 'f' }, timestamp: 1 });
    await assert.rejects(engine.waitFor({ networkIdleMs: 10 }, 40, 5), /1 requests still in flight/);
  });
});
