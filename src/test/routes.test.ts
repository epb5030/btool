import { describe, test } from 'node:test';
import assert from 'node:assert';
import { RouteTable, mockResponse, routeMatcher, validateRoute, contentTypeForFile } from '../../dist/engine/routes.js';
import { BrowserEngine } from '../../dist/engine/browser.js';

describe('routes (#45)', () => {
  test('patterns: substring, glob over the whole URL, /regex/', () => {
    assert.ok(routeMatcher('/ads/')('https://a.test/ads/x.js'));
    assert.ok(routeMatcher('*/api/*')('https://a.test/api/user'));
    assert.ok(!routeMatcher('*/api/*')('https://a.test/v2/apix'));
    assert.ok(!routeMatcher('https://a.test/*.png')('https://a.test/x.png?v=1'), 'a glob matches the whole URL');
    assert.ok(routeMatcher('/\\.(png|jpe?g)(\\?|$)/i')('https://a.test/X.JPG?v=1'));
    assert.throws(() => routeMatcher('/[/'), /Bad route pattern/);
  });

  test('the newest matching route wins, methods filter, hits are counted, removal by id or pattern', () => {
    const t = new RouteTable();
    t.add({ pattern: '/api/', action: 'block' });
    t.add({ pattern: '/api/user', action: 'mock', body: '{}' });
    t.add({ pattern: '/api/', action: 'mock', method: 'post', status: 201 });
    assert.strictEqual(t.match('https://a/api/user')?.id, 2);
    assert.strictEqual(t.match('https://a/api/user', 'POST')?.id, 3);
    assert.strictEqual(t.match('https://a/api/other')?.id, 1);
    assert.strictEqual(t.match('https://a/else'), undefined);
    assert.deepStrictEqual(t.list().map((r) => [r.id, r.hits, r.method]), [[1, 1, undefined], [2, 1, undefined], [3, 1, 'POST']]);
    assert.strictEqual(t.remove(2), 1);
    assert.strictEqual(t.remove('/api/'), 2);
    assert.strictEqual(t.size, 0);
  });

  test('validation', () => {
    assert.throws(() => validateRoute({ pattern: '', action: 'block' }), /needs a URL pattern/);
    assert.throws(() => validateRoute({ pattern: 'x', action: 'block', status: 200 }), /block route takes no status/);
    assert.throws(() => validateRoute({ pattern: 'x', action: 'mock', status: 99 }), /Bad status/);
    assert.throws(() => validateRoute({ pattern: 'x', action: 'skip' } as any), /Unknown route action/);
  });

  test('mock responses: content type guessed or given, CORS open unless set, base64 body', () => {
    const json = mockResponse({ pattern: 'x', action: 'mock', body: '{"a":1}' });
    assert.deepStrictEqual(json, {
      status: 200,
      headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
      bodyBase64: Buffer.from('{"a":1}').toString('base64')
    });
    const custom = mockResponse({ pattern: 'x', action: 'mock', status: 404, body: 'gone', headers: { 'content-type': 'text/x', 'Access-Control-Allow-Origin': 'https://a' } });
    assert.deepStrictEqual(custom.headers, [{ name: 'content-type', value: 'text/x' }, { name: 'Access-Control-Allow-Origin', value: 'https://a' }]);
    assert.strictEqual(mockResponse({ pattern: 'x', action: 'mock', body: '<p>' }).headers[0].value, 'text/html; charset=utf-8');
    assert.strictEqual(contentTypeForFile('/x/fixture.JSON'), 'application/json');
  });

  test('Brave: Fetch on every tab while routes exist; paused requests blocked, mocked or continued', async () => {
    const engine = new BrowserEngine();
    const sent: Array<[string, any, string | undefined]> = [];
    (engine as any).cdp = { send: async (m: string, p: any, o?: any) => { sent.push([m, p, o?.sessionId]); return {}; } };
    (engine as any).cdpSessions = new Map([['T1', 'S1'], ['T2', 'S2']]);
    await engine.addRoute({ pattern: '/ads/', action: 'block' });
    await engine.addRoute({ pattern: '/api', action: 'mock', body: 'hi' });
    assert.deepStrictEqual(sent.filter(([m]) => m === 'Fetch.enable').map(([, , s]) => s), ['S1', 'S2', 'S1', 'S2']);
    sent.length = 0;
    (engine as any).onCdpRequestPaused({ requestId: 'r1', networkId: 'n1', request: { url: 'https://a/ads/x', method: 'GET' } }, 'S2');
    (engine as any).onCdpRequestPaused({ requestId: 'r2', request: { url: 'https://a/api', method: 'GET' } }, 'S1');
    (engine as any).onCdpRequestPaused({ requestId: 'r3', request: { url: 'https://a/page', method: 'GET' } }, 'S1');
    assert.deepStrictEqual(sent.map(([m, p, s]) => [m, p.requestId, s]), [['Fetch.failRequest', 'r1', 'S2'], ['Fetch.fulfillRequest', 'r2', 'S1'], ['Fetch.continueRequest', 'r3', 'S1']]);
    assert.strictEqual(sent[1][1].responseCode, 200);
    assert.strictEqual(Buffer.from(sent[1][1].body, 'base64').toString(), 'hi');
    sent.length = 0;
    assert.strictEqual(await engine.removeRoutes(), 2);
    assert.deepStrictEqual(sent.map(([m, , s]) => [m, s]), [['Fetch.disable', 'S1'], ['Fetch.disable', 'S2']]);
  });

  test('Zen/Firefox: one global intercept; blocked, mocked or continued; removed with the last route', async () => {
    const engine = new BrowserEngine();
    const sent: any[] = [];
    const handlers: Record<string, (p: any) => void> = {};
    (engine as any).bidi = {
      send: async (m: string, p: any) => { sent.push([m, p]); return m === 'network.addIntercept' ? { intercept: 'I1' } : {}; },
      on: (e: string, fn: (p: any) => void) => { handlers[e] = fn; }
    };
    await engine.addRoute({ pattern: '/ads/', action: 'block' });
    await engine.addRoute({ pattern: '/api', action: 'mock', status: 201, body: '{}' });
    assert.deepStrictEqual(sent.filter(([m]) => m === 'network.addIntercept'), [['network.addIntercept', { phases: ['beforeRequestSent'] }]]);
    sent.length = 0;
    const fire = (url: string, isBlocked = true) => handlers['network.beforeRequestSent']({ isBlocked, request: { request: url, url, method: 'GET' } });
    fire('https://a/ads/x');
    fire('https://a/api');
    fire('https://a/page');
    fire('https://a/not-intercepted', false);
    assert.deepStrictEqual(sent.map(([m]) => m), ['network.failRequest', 'network.provideResponse', 'network.continueRequest']);
    assert.strictEqual(sent[1][1].statusCode, 201);
    assert.deepStrictEqual(sent[1][1].headers[0], { name: 'Content-Type', value: { type: 'string', value: 'application/json' } });
    sent.length = 0;
    await engine.removeRoutes();
    assert.deepStrictEqual(sent, [['network.removeIntercept', { intercept: 'I1' }]]);
  });
});
