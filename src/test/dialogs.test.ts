import { describe, test } from 'node:test';
import assert from 'node:assert';
import { BrowserEngine } from '../../dist/engine/browser.js';
import { DaemonServer } from '../../dist/daemon/server.js';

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

describe('dialog modes and answering by hand (#40)', () => {
  function cdpEngine() {
    const { engine, sent, logs } = fakeClient('cdp');
    (engine as any).cdp.targetId = 'T1';
    (engine as any).sessionTarget.set('S1', 'T1');
    (engine as any).sessionTarget.set('S2', 'T2');
    return { engine, sent, logs };
  }

  test('accept and dismiss answer every dialog; prompts get the given text, else their default', () => {
    const { engine, sent } = cdpEngine();
    engine.setDialogMode('accept', 'Bob');
    (engine as any).onCdpDialog({ type: 'prompt', message: 'Name?', defaultPrompt: 'anon' }, 'S1');
    engine.setDialogMode('accept');
    (engine as any).onCdpDialog({ type: 'prompt', message: 'Name?', defaultPrompt: 'anon' }, 'S1');
    engine.setDialogMode('dismiss');
    (engine as any).onCdpDialog({ type: 'alert', message: 'x' }, 'S1');
    assert.deepStrictEqual(sent.map((s) => s.params), [{ accept: true, promptText: 'Bob' }, { accept: true, promptText: 'anon' }, { accept: false }]);
    assert.throws(() => engine.setDialogMode('sometimes' as any), /Unknown dialog mode/);
  });

  test('manual: left open and listed; the current tab\'s is answered first, with prompt text', async () => {
    const { engine, sent, logs } = cdpEngine();
    engine.setDialogMode('manual');
    const next = engine.nextDialog();
    (engine as any).onCdpDialog({ type: 'confirm', message: 'In the background' }, 'S2');
    (engine as any).onCdpDialog({ type: 'prompt', message: 'Name?', defaultPrompt: 'anon' }, 'S1');
    assert.strictEqual(sent.length, 0, 'nothing answered yet');
    assert.strictEqual((await next.promise).message, 'Name?', 'only a dialog in the current tab wakes a waiting command');
    assert.deepStrictEqual(engine.pendingDialogs().map((d) => [d.message, d.tab, d.current]), [['In the background', 'T2', false], ['Name?', 'T1', true]]);
    assert.strictEqual(engine.blockingDialog()?.message, 'Name?');

    const answered = await engine.answerDialog(true, 'Ada');
    assert.strictEqual(answered.message, 'Name?');
    assert.deepStrictEqual(sent.at(-1), { method: 'Page.handleJavaScriptDialog', params: { accept: true, promptText: 'Ada' }, options: { sessionId: 'S1' } });
    assert.strictEqual(engine.blockingDialog(), undefined);
    await engine.answerDialog(false);
    assert.deepStrictEqual(sent.at(-1)?.options, { sessionId: 'S2' }, 'then the newest in another tab');
    await assert.rejects(engine.answerDialog(true), /No dialog is open/);
    assert.ok(logs().includes('dialog: prompt "Name?" (accepted by hand with "Ada")'));
  });

  test('a dialog that closes on its own is forgotten', () => {
    const { engine } = cdpEngine();
    engine.setDialogMode('manual');
    (engine as any).onCdpDialog({ type: 'alert', message: 'x' }, 'S1');
    (engine as any).onDialogClosed('T1');
    assert.deepStrictEqual(engine.pendingDialogs(), []);
  });

  test('BiDi answers with userText', async () => {
    const { engine, sent } = fakeClient('bidi');
    (engine as any).currentContextId = 'C1';
    engine.setDialogMode('manual');
    (engine as any).onBiDiPrompt({ context: 'C1', type: 'prompt', message: 'Name?', defaultValue: 'anon', handler: 'ignore' });
    assert.strictEqual(engine.blockingDialog()?.defaultPrompt, 'anon');
    await engine.answerDialog(true, 'Ada');
    assert.deepStrictEqual(sent, [{ method: 'browsingContext.handleUserPrompt', params: { context: 'C1', accept: true, userText: 'Ada' }, options: undefined }]);
  });

  test('daemon: a page command is refused while a dialog blocks the tab, and returns early when it opens one', async () => {
    const server = new DaemonServer();
    const { engine } = cdpEngine();
    engine.setDialogMode('manual');
    let clicked = 0;
    (engine as any).click = async () => {
      clicked++;
      (engine as any).onCdpDialog({ type: 'confirm', message: 'Sure?' }, 'S1');
      await new Promise(() => {}); // like the real click: stuck until the dialog is answered
    };
    (server as any).engine = engine;
    const opened = await server.handle({ action: 'click', payload: { selector: '#b' } });
    assert.deepStrictEqual([opened.success, opened.dialog?.message, opened.data], [true, 'Sure?', { dialogOpened: true }]);
    const refused = await server.handle({ action: 'click', payload: { selector: '#b' } });
    assert.match(refused.error!, /A confirm dialog "Sure\?" is open in this tab\. Answer it first/);
    assert.strictEqual(clicked, 1);
    // A download wait doesn't touch the page, so the open dialog doesn't block it.
    (engine as any).waitForDownload = async () => ({ path: '/d/x.csv', waitedMs: 0 });
    const download = await server.handle({ action: 'wait-for', payload: { download: true } });
    assert.deepStrictEqual([download.success, download.data.download.path], [true, '/d/x.csv']);
    const pageWait = await server.handle({ action: 'wait-for', payload: { selector: '#x' } });
    assert.strictEqual(pageWait.success, false);
    const listed = await server.handle({ action: 'dialog', payload: { op: 'list' } });
    assert.deepStrictEqual([listed.data.mode, listed.data.pending.length], ['manual', 1]);
    const answered = await server.handle({ action: 'dialog', payload: { op: 'accept' } });
    assert.deepStrictEqual([answered.success, answered.data.accepted, answered.data.pending], [true, true, []]);
  });
});
