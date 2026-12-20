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
