import { describe, test } from 'node:test';
import assert from 'node:assert';
import { BrowserEngine } from '../../dist/engine/browser.js';

function fakeClient(kind: 'bidi' | 'cdp') {
  const engine = new BrowserEngine();
  const sent: Array<{ method: string; params: any; options?: any }> = [];
  (engine as any)[kind] = { send: async (method: string, params: any, options?: any) => { sent.push({ method, params, options }); return {}; } };
  return { engine, sent, logs: () => engine.getLogs().map((l) => `${l.type}: ${l.text}`) };
}

describe('dialogs never stay open (#34)', () => {
  test('alert and beforeunload are accepted; confirm and prompt dismissed', () => {
    assert.deepStrictEqual(['alert', 'beforeunload', 'confirm', 'prompt'].map(BrowserEngine.acceptsDialog), [true, true, false, false]);
  });

  test('CDP: answered in the session that opened it, and logged', () => {
    const { engine, sent, logs } = fakeClient('cdp');
    (engine as any).onCdpDialog({ type: 'confirm', message: 'Delete?', url: 'https://a/' }, 'S-background');
    assert.deepStrictEqual(sent, [{ method: 'Page.handleJavaScriptDialog', params: { accept: false }, options: { sessionId: 'S-background' } }]);
    assert.deepStrictEqual(logs(), ['dialog: confirm "Delete?" (dismissed)']);
  });

  test('BiDi: answered in its context; one the browser already handled is only logged', () => {
    const { engine, sent, logs } = fakeClient('bidi');
    (engine as any).onBiDiPrompt({ context: 'C1', type: 'alert', message: 'hi', handler: 'ignore' });
    (engine as any).onBiDiPrompt({ context: 'C1', type: 'prompt', message: 'name?', handler: 'dismiss' });
    assert.deepStrictEqual(sent.map((s) => [s.method, s.params]), [['browsingContext.handleUserPrompt', { context: 'C1', accept: true }]]);
    assert.deepStrictEqual(logs(), ['dialog: alert "hi" (accepted)', 'dialog: prompt "name?" (dismissed by the browser)']);
  });

  test('dialog entries are not errors', () => {
    const { engine } = fakeClient('cdp');
    (engine as any).onCdpDialog({ type: 'alert', message: 'x' }, 'S');
    assert.deepStrictEqual(engine.getLogs(false, true), []);
  });

  test('CDP: a tab is attached once, with Page enabled, and switching to it reuses that session', async () => {
    const engine = new BrowserEngine();
    const calls: string[] = [];
    let attaches = 0;
    const cdp: any = {
      targetId: 'T1',
      attachToTarget: async (id: string) => { attaches++; calls.push(`attach ${id}`); return `S-${id}`; },
      useSession(targetId: string, sessionId: string) { this.targetId = targetId; calls.push(`use ${sessionId}`); },
      send: async (method: string, _p: any, options?: any) => { calls.push(`${method}${options?.sessionId ? ` @${options.sessionId}` : ''}`); return {}; }
    };
    (engine as any).cdp = cdp;
    (engine as any).tabOrder = ['T1', 'T2'];
    const [a, b] = await Promise.all([(engine as any).cdpSessionFor('T2'), (engine as any).cdpSessionFor('T2')]);
    assert.deepStrictEqual([a, b, attaches], ['S-T2', 'S-T2', 1]);
    assert.ok(calls.includes('Page.enable @S-T2'), 'dialogs are reported on the new session');
    await engine.switchTab('T2');
    assert.strictEqual(attaches, 1);
    assert.ok(calls.includes('use S-T2'));
    assert.ok(calls.includes('Runtime.enable'), 'switching still enables the rest');
  });
});
