import { describe, test } from 'node:test';
import assert from 'node:assert';
import { BrowserEngine, parseViewport } from '../../dist/engine/browser.js';
import { DaemonServer } from '../../dist/daemon/server.js';

describe('viewport (#42)', () => {
  test('sizes, presets, scale, reset and bad input', () => {
    assert.deepStrictEqual(parseViewport('1280x800'), { width: 1280, height: 800, deviceScaleFactor: 1 });
    assert.deepStrictEqual(parseViewport(' 1024 X 700 ', 2), { width: 1024, height: 700, deviceScaleFactor: 2 });
    assert.deepStrictEqual(parseViewport('mobile'), { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    assert.strictEqual(parseViewport('Tablet', 1)?.deviceScaleFactor, 1);
    assert.strictEqual(parseViewport('reset'), undefined);
    assert.throws(() => parseViewport('10x10'), /out of range/);
    assert.throws(() => parseViewport('wide'), /Bad viewport 'wide'/);
    assert.throws(() => parseViewport('800x600', 0), /Bad scale/);
    assert.throws(() => parseViewport('mobile', 20), /Bad scale/);
  });

  test('Brave: every enabled tab, tabs enabled later, mobile adds touch and UA; reset restores the UA', async () => {
    const engine = new BrowserEngine();
    const sent: Array<[string, any, string | undefined]> = [];
    const cdp: any = {
      sessionId: 'S1',
      send: async (method: string, params: any, options?: any) => {
        sent.push([method, params, options?.sessionId]);
        return method === 'Browser.getVersion' ? { userAgent: 'Mozilla/5.0 HeadlessChrome/131' } : {};
      }
    };
    (engine as any).cdp = cdp;
    (engine as any).cdpSessions = new Map([['T1', 'S1'], ['T2', 'S2']]);
    const res = await engine.setViewport(parseViewport('mobile'));
    assert.strictEqual(res.mobileEmulated, true);
    const metrics = sent.filter(([m]) => m === 'Emulation.setDeviceMetricsOverride');
    assert.deepStrictEqual(metrics.map(([, p, s]) => [s, p]), [
      ['S1', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }],
      ['S2', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }]
    ]);
    assert.ok(sent.some(([m, p, s]) => m === 'Emulation.setTouchEmulationEnabled' && p.enabled && s === 'S2'));
    assert.ok(sent.some(([m, p]) => m === 'Emulation.setUserAgentOverride' && /Mobile/.test(p.userAgent)));

    sent.length = 0;
    cdp.sessionId = 'S3';
    await (engine as any).enableCdpSession();
    assert.ok(sent.some(([m, , s]) => m === 'Emulation.setDeviceMetricsOverride' && s === 'S3'), 'a tab switched to later gets it too');

    sent.length = 0;
    await engine.setViewport(undefined);
    assert.ok(sent.some(([m, , s]) => m === 'Emulation.clearDeviceMetricsOverride' && s === 'S1'));
    assert.ok(sent.some(([m, p]) => m === 'Emulation.setUserAgentOverride' && p.userAgent === 'Mozilla/5.0 HeadlessChrome/131'));
    assert.strictEqual(engine.viewportSetting, undefined);
  });

  test('Zen/Firefox: browsingContext.setViewport per tab, null to reset', async () => {
    const engine = new BrowserEngine();
    const sent: any[] = [];
    (engine as any).bidi = { send: async (method: string, params: any) => { sent.push([method, params]); return {}; } };
    (engine as any).tabOrder = ['A', 'B'];
    const res = await engine.setViewport({ width: 800, height: 600, deviceScaleFactor: 2, mobile: true });
    assert.strictEqual(res.mobileEmulated, false);
    assert.deepStrictEqual(sent, [
      ['browsingContext.setViewport', { context: 'A', viewport: { width: 800, height: 600 }, devicePixelRatio: 2 }],
      ['browsingContext.setViewport', { context: 'B', viewport: { width: 800, height: 600 }, devicePixelRatio: 2 }]
    ]);
    sent.length = 0;
    await engine.setViewport(undefined);
    assert.deepStrictEqual(sent[0], ['browsingContext.setViewport', { context: 'A', viewport: null, devicePixelRatio: null }]);
  });
});

describe('viewport on Zen/Firefox with a stale tab', () => {
  test('a context that is gone is skipped and forgotten; the current tab failing is still an error', async () => {
    const engine = new BrowserEngine();
    (engine as any).currentContextId = 'A';
    (engine as any).tabOrder = ['A', 'GONE'];
    (engine as any).bidi = {
      send: async (_m: string, p: any) => {
        if (p.context === 'GONE') throw new Error('BiDi Error (no such frame) in browsingContext.setViewport: Browsing Context with id GONE not found');
        return {};
      }
    };
    await engine.setViewport({ width: 800, height: 600 });
    assert.deepStrictEqual((engine as any).tabOrder, ['A']);
    (engine as any).currentContextId = 'GONE';
    (engine as any).tabOrder = ['GONE'];
    await assert.rejects(engine.setViewport({ width: 800, height: 600 }), /no such frame/);
  });

  test('daemon: a start whose viewport fails closes the browser it launched', async () => {
    const server = new DaemonServer();
    const calls: string[] = [];
    (server as any).engine = {
      isActive: false,
      launch: async () => { calls.push('launch'); },
      setViewport: async () => { calls.push('setViewport'); throw new Error('no such frame'); },
      close: async () => { calls.push('close'); }
    };
    const res = await server.handle({ action: 'start', payload: { browser: 'brave', viewport: { width: 800, height: 600 } } });
    assert.deepStrictEqual([res.success, res.error], [false, 'no such frame']);
    assert.deepStrictEqual(calls, ['launch', 'setViewport', 'close']);
  });
});
