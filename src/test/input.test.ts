import { describe, test } from 'node:test';
import assert from 'node:assert';
import {
  keyDef, parseChord, cdpChord, cdpType, cdpClick, bidiChord, bidiType, bidiClick, bidiWheel
} from '../../dist/engine/input.js';
import { BrowserEngine } from '../../dist/engine/browser.js';

describe('keys', () => {
  test('names, aliases and characters', () => {
    assert.deepStrictEqual(keyDef('Enter'), { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r', wd: '\uE007' });
    assert.strictEqual(keyDef('esc').key, 'Escape');
    assert.strictEqual(keyDef('ctrl').modifier, 2);
    assert.strictEqual(keyDef('f5').wd, '\uE035');
    assert.deepStrictEqual(keyDef('a'), { key: 'a', code: 'KeyA', keyCode: 65, text: 'a', wd: 'a' });
    assert.strictEqual(keyDef('7').code, 'Digit7');
    assert.strictEqual(keyDef('😀').key, '😀', 'one grapheme even if two UTF-16 units');
    assert.throws(() => keyDef('Bogus'), /Unknown key 'Bogus'/);
  });

  test('chords', () => {
    const { modifiers, key } = parseChord('Control+Shift+t');
    assert.deepStrictEqual(modifiers.map((m) => m.key), ['Control', 'Shift']);
    assert.strictEqual(key.key, 't');
    assert.strictEqual(parseChord('Control++').key.key, '+');
    assert.throws(() => parseChord('a+b'), /'a' in 'a\+b' is not a modifier/);
    assert.throws(() => parseChord('Control+'), /Can't parse/);
  });
});

describe('CDP input', () => {
  test('a shortcut holds the modifier and inserts no text', () => {
    const calls = cdpChord('Control+a');
    assert.deepStrictEqual(calls.map((c) => [c.params.type, c.params.key, c.params.modifiers, c.params.text]), [
      ['rawKeyDown', 'Control', 2, undefined],
      ['rawKeyDown', 'a', 2, undefined],
      ['keyUp', 'a', 2, undefined],
      ['keyUp', 'Control', 0, undefined]
    ]);
  });

  test('Enter types a newline; Shift+a types "A"', () => {
    assert.strictEqual(cdpChord('Enter')[0].params.text, '\r');
    const shiftA = cdpChord('Shift+a');
    assert.deepStrictEqual([shiftA[1].params.key, shiftA[1].params.text, shiftA[1].params.modifiers], ['A', 'A', 8]);
  });

  test('typing sends key events per character and insertText for what a keyboard can\'t type', () => {
    const calls = cdpType('aB!é');
    assert.deepStrictEqual(calls.map((c) => [c.method.split('.')[1], c.params.type ?? '', c.params.text ?? '', c.params.modifiers ?? '']), [
      ['dispatchKeyEvent', 'keyDown', 'a', 0], ['dispatchKeyEvent', 'keyUp', '', 0],
      ['dispatchKeyEvent', 'keyDown', 'B', 8], ['dispatchKeyEvent', 'keyUp', '', 8],
      ['dispatchKeyEvent', 'keyDown', '!', 8], ['dispatchKeyEvent', 'keyUp', '', 8],
      ['insertText', '', 'é', '']
    ]);
    assert.strictEqual(cdpType('\t')[0].params.type, 'rawKeyDown', 'Tab inserts no text');
  });

  test('a double click counts up', () => {
    const calls = cdpClick(10, 20, 'left', 2);
    assert.deepStrictEqual(calls.map((c) => [c.params.type, c.params.clickCount ?? 0]), [
      ['mouseMoved', 0], ['mousePressed', 1], ['mouseReleased', 1], ['mousePressed', 2], ['mouseReleased', 2]
    ]);
    assert.strictEqual(cdpClick(1, 1, 'right')[1].params.buttons, 2);
  });
});

describe('BiDi input', () => {
  test('click, chord, text and wheel sources', () => {
    assert.deepStrictEqual(bidiClick(10.6, 20.2, 'right'), [{
      type: 'pointer', id: 'btool-mouse', parameters: { pointerType: 'mouse' },
      actions: [{ type: 'pointerMove', x: 11, y: 20, origin: 'viewport' }, { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 }]
    }]);
    assert.deepStrictEqual((bidiChord('Meta+Enter')[0].actions as any[]).map((a) => [a.type, a.value]), [
      ['keyDown', '\uE03D'], ['keyDown', '\uE007'], ['keyUp', '\uE007'], ['keyUp', '\uE03D']
    ]);
    assert.deepStrictEqual((bidiType('é\n')[0].actions as any[]).map((a) => a.value), ['é', 'é', '\uE007', '\uE007']);
    assert.strictEqual((bidiWheel(1, 2, 0, 300)[0].actions as any[])[0].deltaY, 300);
  });
});

describe('engine input dispatch', () => {
  /** An engine whose evaluate answers `point` and records every protocol call. */
  function recording(kind: 'cdp' | 'bidi', point: any) {
    const engine = new BrowserEngine();
    const calls: Array<{ method: string; params: any }> = [];
    const send = async (method: string, params: any) => {
      calls.push({ method, params });
      if (kind === 'cdp') return method === 'Runtime.evaluate' ? { result: { type: 'object', value: point } } : {};
      return method === 'script.evaluate'
        ? { type: 'success', result: { type: 'object', value: Object.entries(point).map(([k, v]) => [k, v === null ? { type: 'null' } : { type: typeof v, value: v }]) } }
        : {};
    };
    if (kind === 'cdp') (engine as any).cdp = { send };
    else {
      (engine as any).bidi = { send };
      (engine as any).currentContextId = 'ctx';
    }
    return { engine, calls };
  }

  test('CDP click sends mouse events at the element\'s center', async () => {
    const { engine, calls } = recording('cdp', { x: 50, y: 60, covered: null });
    await engine.click('3');
    assert.match(calls[0].params.expression, /data-btool-id=\\"3\\"/);
    assert.deepStrictEqual(calls.slice(1).map((c) => [c.method, c.params.type, c.params.x, c.params.y]), [
      ['Input.dispatchMouseEvent', 'mouseMoved', 50, 60],
      ['Input.dispatchMouseEvent', 'mousePressed', 50, 60],
      ['Input.dispatchMouseEvent', 'mouseReleased', 50, 60]
    ]);
  });

  test('BiDi click performs pointer actions in the current context', async () => {
    const { engine, calls } = recording('bidi', { x: 5, y: 6, covered: null });
    await engine.click('#b', 0, { clickCount: 2 });
    const perform = calls.find((c) => c.method === 'input.performActions')!;
    assert.strictEqual(perform.params.context, 'ctx');
    assert.strictEqual(perform.params.actions[0].actions.filter((a: any) => a.type === 'pointerDown').length, 2);
  });

  test('a covered element is refused unless forced', async () => {
    const covered = recording('cdp', { x: 1, y: 2, covered: '<div#overlay>' });
    await assert.rejects(covered.engine.click('#under'), /covered by <div#overlay> at \(1, 2\)/);
    assert.strictEqual(covered.calls.length, 1, 'no mouse events were sent');
    await covered.engine.click('#under', 0, { force: true });
    assert.ok(covered.calls.some((c) => c.params.type === 'mousePressed'));
  });

  test('an element with no box cannot be clicked with the mouse', async () => {
    const { engine } = recording('cdp', { error: 'Element #h has no size (hidden, or display: none)' });
    await assert.rejects(engine.click('#h', 0, { force: true }), /no size.*js click method/);
  });

  test('BiDi typing with a delay puts pauses between keys', async () => {
    const { engine, calls } = recording('bidi', {});
    await engine.type(null, 'ab', { delayMs: 30 });
    const actions = calls.find((c) => c.method === 'input.performActions')!.params.actions[0].actions;
    assert.deepStrictEqual(actions.map((a: any) => a.type), ['keyDown', 'keyUp', 'pause', 'keyDown', 'keyUp']);
  });

  test('a bad key fails before the target is focused', async () => {
    const { engine, calls } = recording('cdp', {});
    await assert.rejects(engine.press('Nope', '#t'), /Unknown key/);
    assert.strictEqual(calls.length, 0);
  });
});
