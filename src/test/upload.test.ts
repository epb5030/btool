import { describe, test } from 'node:test';
import assert from 'node:assert';
import * as path from 'node:path';
import { BrowserEngine } from '../../dist/engine/browser.js';

const FILE = process.execPath; // any file that exists

describe('upload (#41)', () => {
  test('Brave: the element by reference, then DOM.setFileInputFiles with absolute paths', async () => {
    const engine = new BrowserEngine();
    const sent: any[] = [];
    (engine as any).cdp = {
      send: async (method: string, params: any) => {
        sent.push([method, params]);
        if (method === 'Runtime.evaluate') {
          return params.returnByValue === false
            ? { result: { type: 'object', subtype: 'node', objectId: 'el-1' } }
            : { result: { value: { files: [{ name: 'node', size: 1 }] } } };
        }
        return {};
      }
    };
    const res = await engine.upload('#f', [FILE]);
    assert.deepStrictEqual(res, { files: [{ name: 'node', size: 1 }] });
    const methods = sent.map(([m]) => m);
    assert.deepStrictEqual(methods.slice(0, 2), ['Runtime.evaluate', 'DOM.setFileInputFiles']);
    assert.deepStrictEqual(sent[1][1], { files: [path.resolve(FILE)], objectId: 'el-1' });
    assert.ok(methods.includes('Runtime.releaseObject'));
    assert.match(sent[0][1].expression, /not an <input type=file>/);
  });

  test('Zen/Firefox: a shared reference, then input.setFiles in the current context', async () => {
    const engine = new BrowserEngine();
    const sent: any[] = [];
    (engine as any).currentContextId = 'C';
    (engine as any).bidi = {
      send: async (method: string, params: any) => {
        sent.push([method, params]);
        if (method === 'script.evaluate' && params.resultOwnership === 'root') return { type: 'success', result: { type: 'node', sharedId: 'n-1' } };
        if (method === 'script.evaluate') return { type: 'success', result: { type: 'object', value: [['files', { type: 'array', value: [] }]] } };
        return {};
      }
    };
    await engine.upload('#f', [FILE, FILE]);
    assert.deepStrictEqual(sent[1], ['input.setFiles', { context: 'C', element: { sharedId: 'n-1' }, files: [FILE, FILE] }]);
    assert.match(sent[0][1].expression, /takes one file/);
  });

  test('missing files and no files are refused before the page is touched', async () => {
    const engine = new BrowserEngine();
    let calls = 0;
    (engine as any).cdp = { send: async () => { calls++; return {}; } };
    await assert.rejects(engine.upload('#f', ['/no/such/file.txt']), /No such file: \/no\/such\/file\.txt/);
    await assert.rejects(engine.upload('#f', [path.dirname(FILE)]), /Not a file/);
    await assert.rejects(engine.upload('#f', []), /at least one file/);
    assert.strictEqual(calls, 0);
  });
});

describe('upload into an iframe on Zen/Firefox', () => {
  test('when the tab context has no such element, the iframe that holds it sets the files', async () => {
    const engine = new BrowserEngine();
    const sent: any[] = [];
    (engine as any).currentContextId = 'TOP';
    (engine as any).frameParent = new Map([['F1', 'TOP'], ['F2', 'F1'], ['OTHER', 'TAB2']]);
    (engine as any).bidi = {
      send: async (method: string, params: any) => {
        sent.push([method, params.context ?? params.target?.context]);
        if (method === 'script.evaluate' && params.resultOwnership === 'root') return { type: 'success', result: { type: 'node', sharedId: `node-in-${params.target.context}` } };
        if (method === 'script.evaluate') return { type: 'success', result: { type: 'object', value: [['files', { type: 'array', value: [] }]] } };
        if (method === 'input.setFiles' && params.context !== 'F2') throw new Error('BiDi Error (no such element) in input.setFiles: not in this context');
        return {};
      }
    };
    await engine.upload('#f', [process.execPath]);
    const setFiles = sent.filter(([m]) => m === 'input.setFiles').map(([, c]) => c);
    assert.deepStrictEqual(setFiles, ['TOP', 'F1', 'F2']);
    assert.ok(!sent.some(([, c]) => c === 'OTHER'), 'frames of other tabs are left alone');
  });
});
