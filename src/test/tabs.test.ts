import { describe, test } from 'node:test';
import assert from 'node:assert';
import { BrowserEngine } from '../../dist/engine/browser.js';
import { DEEP_DOM_JS, withDeepDom } from '../../dist/engine/dom.js';
import { A11Y_SCRIPT, formatA11y } from '../../dist/engine/a11y.js';

/** A BiDi engine over a fake browser with the given top-level contexts. */
function bidiEngine(contexts: Array<{ context: string; url: string; title?: string; originalOpener?: string }>) {
  const engine = new BrowserEngine();
  const sent: Array<{ method: string; params: any }> = [];
  let created = 0;
  const send = async (method: string, params: any) => {
    sent.push({ method, params });
    switch (method) {
      case 'browsingContext.getTree':
        return { contexts: contexts.map(({ title, ...c }) => ({ ...c, children: [] })) };
      case 'script.evaluate': {
        const c = contexts.find((x) => x.context === params.target.context);
        return { type: 'success', result: { type: 'string', value: c?.title ?? '' } };
      }
      case 'browsingContext.create': {
        const context = `new${++created}`;
        contexts.push({ context, url: 'about:blank' });
        return { context };
      }
      case 'browsingContext.close':
        contexts.splice(contexts.findIndex((c) => c.context === params.context), 1);
        return {};
      default:
        return {};
    }
  };
  (engine as any).bidi = { send };
  (engine as any).currentContextId = contexts[0]?.context ?? null;
  (engine as any).tabOrder = contexts.map((c) => c.context);
  return { engine, sent, contexts };
}

describe('tabs (BiDi)', () => {
  test('listed in the order they opened, numbered from 1, with the current one marked', async () => {
    const { engine } = bidiEngine([
      { context: 'A', url: 'https://a/', title: 'A' },
      { context: 'B', url: 'https://b/', title: 'B', originalOpener: 'A' }
    ]);
    assert.deepStrictEqual(await engine.listTabs(), [
      { index: 1, id: 'A', url: 'https://a/', title: 'A', active: true },
      { index: 2, id: 'B', url: 'https://b/', title: 'B', active: false, opener: 'A' }
    ]);
  });

  test('switch by number, id or unique prefix; bad references are explained', async () => {
    const { engine, sent } = bidiEngine([{ context: 'ctx-1', url: 'a' }, { context: 'ctx-22', url: 'b' }]);
    assert.strictEqual((await engine.switchTab(2)).id, 'ctx-22');
    assert.strictEqual((engine as any).currentContextId, 'ctx-22');
    assert.ok(sent.some((s) => s.method === 'browsingContext.activate' && s.params.context === 'ctx-22'));
    assert.strictEqual((await engine.switchTab('ctx-1')).id, 'ctx-1');
    assert.strictEqual((await engine.resolveTab('ctx-2')).id, 'ctx-22');
    await assert.rejects(engine.switchTab(5), /No tab 5: there are 2 tabs/);
    await assert.rejects(engine.resolveTab('ctx-'), /matches several tabs/);
    await assert.rejects(engine.resolveTab('zzz'), /No tab with id 'zzz'/);
  });

  test('a new tab becomes current; closing the current tab moves to its neighbour', async () => {
    const { engine } = bidiEngine([{ context: 'A', url: 'a' }]);
    const tab = await engine.newTab();
    assert.deepStrictEqual([tab.index, tab.id, tab.active], [2, 'new1', true]);
    const res = await engine.closeTab();
    assert.strictEqual(res.closed, 'new1');
    assert.strictEqual(res.current.id, 'A');
    await assert.rejects(engine.closeTab(), /only tab; use stop/);
  });

  test('popups are followed only when asked; a closed current tab falls back to the last one', async () => {
    const { engine, contexts } = bidiEngine([{ context: 'A', url: 'a' }]);
    contexts.push({ context: 'P', url: 'popup' });
    (engine as any).onTabOpened('P', 'A');
    assert.strictEqual((engine as any).currentContextId, 'A');

    engine.followPopups = true;
    contexts.push({ context: 'Q', url: 'popup2' });
    (engine as any).onTabOpened('Q', 'A');
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual((engine as any).currentContextId, 'Q');

    contexts.splice(contexts.findIndex((c) => c.context === 'Q'), 1);
    (engine as any).onTabClosed('Q');
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual((engine as any).currentContextId, 'P');
  });
});

describe('page scripts', () => {
  test('the deep DOM helpers parse', () => {
    assert.doesNotThrow(() => new Function(withDeepDom('return __find("x")')));
    assert.match(DEEP_DOM_JS, /const __hit = /);
  });

  test('every script btool sends to the page is valid JavaScript', async () => {
    // Capture the expressions without running them: a syntax error from template-literal
    // escaping (e.g. "\n" or /\s+/ inside a TypeScript template) shows up here.
    const scripts: string[] = [];
    const engine = new BrowserEngine();
    (engine as any).cdp = {
      send: async (method: string, params: any) => {
        if (method === 'Runtime.evaluate') {
          scripts.push(params.expression);
          // Plausible answers so each method gets past its first script.
          return { result: { type: 'object', objectId: 'obj-1', value: { x: 1, y: 1, covered: null, met: true, url: 'u', left: 0, top: 0, width: 1, height: 1, files: [], deviceScaleFactor: 1 } } };
        }
        return { data: Buffer.from('png').toString('base64') };
      }
    };
    const os = await import('node:os');
    const path = await import('node:path');
    await engine.tagElements();
    await engine.getSnapshot();
    await engine.fill('#a', 'v');
    await engine.select('#s', ['x']);
    await engine.click('#a');
    await engine.click('#a', 0, { method: 'js' });
    await engine.type('#a', 'x');
    await engine.scroll({ to: 'bottom' });
    await engine.waitFor({ selector: '#a' });
    await engine.waitFor({ gone: '#a' });
    await engine.waitFor({ text: 'a\nb' });
    await engine.getA11ySnapshot();
    await engine.upload('#f', [process.execPath]);
    await engine.measureViewport();
    await engine.captureScreenshot(path.join(os.tmpdir(), `btool-syntax-${process.pid}.png`), { selector: '#a' });
    await (await import('node:fs/promises')).rm(path.join(os.tmpdir(), `btool-syntax-${process.pid}.png`), { force: true });
    assert.ok(scripts.length >= 14);
    assert.ok(scripts.some((s) => s.includes('const LANDMARKS')));
    for (const s of scripts) {
      assert.doesNotThrow(() => new Function(`return ${s}`), `invalid script:\n${s.slice(0, 500)}`);
    }
  });
});

describe('accessibility snapshot', () => {
  test('the page script parses', () => {
    assert.doesNotThrow(() => new Function(withDeepDom(A11Y_SCRIPT)));
  });

  test('formats as an indented outline with names, IDs and states', () => {
    const text = formatA11y([
      { role: 'main', children: [
        { role: 'heading', name: 'Checkout', props: { level: 1 } },
        { role: 'textbox', name: 'Email', id: 4, props: { required: true, value: '' } },
        { role: 'checkbox', name: 'Remember "me"', id: 7, props: { checked: false } }
      ] },
      { role: 'button', name: 'Accept', id: 9 }
    ]);
    assert.strictEqual(text, [
      '- main',
      '  - heading "Checkout" level=1',
      '  - textbox "Email" [4] required value=""',
      '  - checkbox "Remember \\"me\\"" [7] checked=false',
      '- button "Accept" [9]'
    ].join('\n'));
  });
});
