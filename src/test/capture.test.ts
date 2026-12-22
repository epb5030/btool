import { describe, test } from 'node:test';
import assert from 'node:assert';
import { Capture, MAX_ENTRIES } from '../../dist/engine/capture.js';
import { formatNetworkEvent } from '../../dist/cli/index.js';

describe('CDP capture', () => {
  test('a request is recorded at start with its real method, then completed with status and duration', () => {
    const c = new Capture(() => 0);
    c.onCDP('Network.requestWillBeSent', { requestId: 'r1', request: { method: 'POST', url: 'https://a/api' }, type: 'XHR', timestamp: 100, wallTime: 1700000000 });
    assert.deepStrictEqual(c.getNetwork(), [{ method: 'POST', url: 'https://a/api', state: 'pending', resourceType: 'XHR', timestamp: 1700000000000 }]);
    c.onCDP('Network.responseReceived', { requestId: 'r1', response: { status: 201, statusText: 'Created' } });
    c.onCDP('Network.loadingFinished', { requestId: 'r1', timestamp: 100.25 });
    const [ev] = c.getNetwork();
    assert.strictEqual(ev.state, 'complete');
    assert.strictEqual(ev.status, 201);
    assert.strictEqual(ev.durationMs, 250);
  });

  test('failed and blocked requests carry the error text', () => {
    const c = new Capture();
    c.onCDP('Network.requestWillBeSent', { requestId: 'a', request: { method: 'GET', url: 'https://nope.invalid/' } });
    c.onCDP('Network.loadingFailed', { requestId: 'a', errorText: 'net::ERR_NAME_NOT_RESOLVED' });
    c.onCDP('Network.requestWillBeSent', { requestId: 'b', request: { method: 'GET', url: 'https://ads/' } });
    c.onCDP('Network.loadingFailed', { requestId: 'b', errorText: 'net::ERR_BLOCKED_BY_CLIENT', blockedReason: 'inspector' });
    c.onCDP('Network.requestWillBeSent', { requestId: 'c', request: { method: 'GET', url: 'https://slow/' } });
    c.onCDP('Network.loadingFailed', { requestId: 'c', canceled: true, errorText: 'net::ERR_ABORTED' });
    assert.deepStrictEqual(c.getNetwork().map((e) => [e.state, e.error]), [
      ['failed', 'net::ERR_NAME_NOT_RESOLVED'],
      ['failed', 'blocked: inspector'],
      ['failed', 'canceled']
    ]);
  });

  test('each redirect hop is its own entry', () => {
    const c = new Capture();
    c.onCDP('Network.requestWillBeSent', { requestId: 'r', request: { method: 'GET', url: 'http://a/' } });
    c.onCDP('Network.requestWillBeSent', { requestId: 'r', request: { method: 'GET', url: 'https://a/' }, redirectResponse: { status: 301 } });
    c.onCDP('Network.responseReceived', { requestId: 'r', response: { status: 200 } });
    c.onCDP('Network.loadingFinished', { requestId: 'r' });
    assert.deepStrictEqual(c.getNetwork().map((e) => [e.url, e.status, e.state]), [
      ['http://a/', 301, 'complete'],
      ['https://a/', 200, 'complete']
    ]);
  });

  test('uncaught exceptions, console args and browser messages are logged', () => {
    const c = new Capture();
    c.onCDP('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x is not a function\n    at foo (a.js:1:2)' }, url: 'https://a/a.js' } });
    c.onCDP('Runtime.consoleAPICalled', { type: 'warning', args: [{ type: 'string', value: 'n =' }, { type: 'number', value: 0 }, { type: 'boolean', value: false }, { type: 'object', description: 'Object' }] });
    c.onCDP('Log.entryAdded', { entry: { level: 'error', text: 'Refused to load the script', source: 'security', url: 'https://a/' } });
    const logs = c.getLogs();
    assert.deepStrictEqual(logs.map((l) => [l.type, l.level, l.text]), [
      ['exception', 'error', 'Uncaught TypeError: x is not a function'],
      ['console', 'warn', 'n = 0 false Object'],
      ['browser', 'error', 'Refused to load the script']
    ]);
  });
});

describe('BiDi capture', () => {
  test('start, completion and fetch errors, with redirects kept apart', () => {
    const c = new Capture();
    c.onBiDi('network.beforeRequestSent', { request: { request: '7', method: 'GET', url: 'http://a/' }, redirectCount: 0, timestamp: 1000 });
    c.onBiDi('network.responseCompleted', { request: { request: '7', method: 'GET', url: 'http://a/' }, redirectCount: 0, response: { status: 302 }, timestamp: 1010 });
    c.onBiDi('network.beforeRequestSent', { request: { request: '7', method: 'GET', url: 'https://a/' }, redirectCount: 1, timestamp: 1010 });
    c.onBiDi('network.responseCompleted', { request: { request: '7', method: 'GET', url: 'https://a/' }, redirectCount: 1, response: { status: 200 }, timestamp: 1050 });
    c.onBiDi('network.beforeRequestSent', { request: { request: '8', method: 'PUT', url: 'https://x.invalid/' }, redirectCount: 0, timestamp: 2000 });
    c.onBiDi('network.fetchError', { request: { request: '8', method: 'PUT', url: 'https://x.invalid/' }, redirectCount: 0, errorText: 'NS_ERROR_UNKNOWN_HOST', timestamp: 2005 });
    c.onBiDi('network.beforeRequestSent', { request: { request: '9', method: 'GET', url: 'https://slow/' }, redirectCount: 0, timestamp: 3000 });
    assert.deepStrictEqual(c.getNetwork().map((e) => [e.method, e.url, e.state, e.status ?? e.error ?? null, e.durationMs ?? null]), [
      ['GET', 'http://a/', 'complete', 302, 10],
      ['GET', 'https://a/', 'complete', 200, 40],
      ['PUT', 'https://x.invalid/', 'failed', 'NS_ERROR_UNKNOWN_HOST', 5],
      ['GET', 'https://slow/', 'pending', null, null]
    ]);
  });

  test('JavaScript errors are logged as exceptions', () => {
    const c = new Capture();
    c.onBiDi('log.entryAdded', { type: 'javascript', level: 'error', text: 'ReferenceError: y is not defined', timestamp: 5 });
    c.onBiDi('log.entryAdded', { type: 'console', method: 'log', level: 'info', text: 'hello', timestamp: 6 });
    assert.deepStrictEqual(c.getLogs().map((l) => [l.type, l.level, l.text]), [
      ['exception', 'error', 'ReferenceError: y is not defined'],
      ['console', 'info', 'hello']
    ]);
  });
});

describe('capture buffers', () => {
  test('clearing keeps requests still in flight, so their completion is not lost', () => {
    const c = new Capture();
    c.onCDP('Network.requestWillBeSent', { requestId: 'done', request: { method: 'GET', url: 'a' } });
    c.onCDP('Network.loadingFinished', { requestId: 'done' });
    c.onCDP('Network.requestWillBeSent', { requestId: 'open', request: { method: 'GET', url: 'b' } });
    assert.strictEqual(c.getNetwork(true).length, 2);
    c.onCDP('Network.loadingFinished', { requestId: 'open' });
    assert.deepStrictEqual(c.getNetwork().map((e) => [e.url, e.state]), [['b', 'complete']]);
  });

  test('old entries are dropped past the limit', () => {
    const c = new Capture();
    for (let i = 0; i < MAX_ENTRIES + 10; i++) {
      c.onCDP('Network.requestWillBeSent', { requestId: String(i), request: { method: 'GET', url: String(i) } });
      c.onCDP('Runtime.consoleAPICalled', { type: 'log', args: [{ value: i }] });
    }
    assert.strictEqual(c.getNetwork().length, MAX_ENTRIES);
    assert.strictEqual(c.getNetwork()[0].url, '10');
    assert.strictEqual(c.getLogs().length, MAX_ENTRIES);
    // A dropped request's completion is ignored rather than resurrecting it.
    c.onCDP('Network.loadingFinished', { requestId: '0' });
    assert.strictEqual(c.getNetwork().length, MAX_ENTRIES);
  });

  test('CLI formatting', () => {
    assert.strictEqual(formatNetworkEvent({ method: 'GET', url: 'u', state: 'complete', status: 404, durationMs: 12 }), '[404] GET u (12ms)');
    assert.strictEqual(formatNetworkEvent({ method: 'POST', url: 'u', state: 'failed', error: 'net::ERR_FAILED', durationMs: 3 }), '[FAILED net::ERR_FAILED] POST u (3ms)');
    assert.strictEqual(formatNetworkEvent({ method: 'GET', url: 'u', state: 'pending' }), '[PENDING] GET u');
  });
});

describe('capture filters and clearing', () => {
  test('errorsOnly with clear removes only the errors returned', () => {
    const c = new Capture();
    c.onCDP('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'hello' }], timestamp: 1 });
    c.onCDP('Runtime.exceptionThrown', { timestamp: 2, exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x' } } });
    const errors = c.getLogs(true, true);
    assert.deepStrictEqual(errors.map((l) => l.type), ['exception']);
    assert.deepStrictEqual(c.getLogs().map((l) => l.text), ['hello']);
  });

  test('failedOnly with clear removes only the failures returned', () => {
    const c = new Capture();
    for (const [id, status] of [['a', 200], ['b', 404]] as const) {
      c.onCDP('Network.requestWillBeSent', { requestId: id, request: { method: 'GET', url: id } });
      c.onCDP('Network.responseReceived', { requestId: id, response: { status } });
      c.onCDP('Network.loadingFinished', { requestId: id });
    }
    assert.deepStrictEqual(c.getNetwork(true, true).map((e) => e.url), ['b']);
    assert.deepStrictEqual(c.getNetwork().map((e) => e.url), ['a']);
  });

  test('requests abandoned on a tab switch are marked failed and can be cleared', () => {
    const c = new Capture();
    c.onCDP('Network.requestWillBeSent', { requestId: 'r', request: { method: 'GET', url: 'slow' } });
    c.abandonInFlight();
    assert.strictEqual(c.inFlight(), 0);
    const [ev] = c.getNetwork(true);
    assert.strictEqual(ev.state, 'failed');
    assert.match(ev.error!, /abandoned/);
    assert.strictEqual(c.getNetwork().length, 0);
  });
});
