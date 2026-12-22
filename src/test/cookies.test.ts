import { describe, test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { normalizeCookie, toBiDiCookie, toCdpCookie } from '../../dist/engine/cookies.js';
import { BrowserEngine } from '../../dist/engine/browser.js';

const cdpCookie = { name: 'sid', value: 'abc', domain: '.a.test', path: '/', expires: -1, size: 6, httpOnly: true, secure: true, session: true, sameSite: 'Lax', priority: 'Medium', sourceScheme: 'Secure', sourcePort: 443 };
const bidiCookie = { name: 'sid', value: { type: 'string', value: 'abc' }, domain: '.a.test', path: '/', size: 6, httpOnly: true, secure: true, sameSite: 'lax' };

describe('cookie format (#37)', () => {
  test('CDP and BiDi cookies save to the same shape', () => {
    const expected = { name: 'sid', value: 'abc', domain: '.a.test', path: '/', httpOnly: true, secure: true, sameSite: 'Lax' };
    assert.deepStrictEqual(normalizeCookie(cdpCookie), expected);
    assert.deepStrictEqual(normalizeCookie(bidiCookie), expected);
  });

  test('expiry: seconds kept, session cookies have none, "default" sameSite is unset', () => {
    assert.strictEqual(normalizeCookie({ name: 'a', value: 'b', expires: 1900000000 }).expires, 1900000000);
    assert.strictEqual(normalizeCookie({ name: 'a', value: { type: 'string', value: 'b' }, expiry: 1900000000 }).expires, 1900000000);
    assert.strictEqual(normalizeCookie({ name: 'a', value: 'b', expires: 1900000000, session: true }).expires, undefined);
    assert.strictEqual(normalizeCookie({ name: 'a', value: 'b', sameSite: 'default' }).sameSite, undefined);
  });

  test('an empty value is a cookie; a missing name is an error', () => {
    assert.strictEqual(normalizeCookie({ name: 'e', value: '' }).value, '');
    assert.throws(() => normalizeCookie({ value: 'x' }), /needs a name/);
  });

  test('to CDP and to BiDi', () => {
    const c = normalizeCookie({ ...cdpCookie, expires: 1900000000.5, session: false });
    assert.deepStrictEqual(toCdpCookie(c), { name: 'sid', value: 'abc', domain: '.a.test', path: '/', expires: 1900000000.5, httpOnly: true, secure: true, sameSite: 'Lax' });
    assert.deepStrictEqual(toBiDiCookie(c), { name: 'sid', value: { type: 'string', value: 'abc' }, domain: '.a.test', path: '/', expiry: 1900000000, httpOnly: true, secure: true, sameSite: 'lax' });
  });

  test('no domain: the current page is used, or it fails', () => {
    const c = normalizeCookie({ name: 'n', value: 'v' });
    assert.deepStrictEqual(toCdpCookie(c, 'http://h.test/x'), { name: 'n', value: 'v', url: 'http://h.test/x', path: '/' });
    assert.strictEqual(toBiDiCookie(c, 'h.test').domain, 'h.test');
    assert.throws(() => toBiDiCookie(c), /no domain/);
  });

  test('a non-text BiDi value round-trips as base64', () => {
    const c = normalizeCookie({ name: 'b', value: { type: 'base64', value: 'AAE=' }, domain: 'a.test' });
    assert.deepStrictEqual([c.value, c.valueBase64], ['', 'AAE=']);
    assert.deepStrictEqual(toBiDiCookie(c).value, { type: 'base64', value: 'AAE=' });
  });
});

describe('engine cookies', () => {
  test('CDP reads every cookie browser-wide (#36)', async () => {
    const engine = new BrowserEngine();
    const sent: any[] = [];
    (engine as any).cdp = { send: async (method: string, _p: any, options?: any) => { sent.push([method, options]); return { cookies: [cdpCookie] }; } };
    const cookies = await engine.getCookies();
    assert.deepStrictEqual(sent, [['Storage.getCookies', { browserLevel: true }]]);
    assert.strictEqual(cookies[0].value, 'abc');
  });

  test('BiDi load: a Brave-saved file sets real cookies, and failures are listed, not faked', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-cookietest-'));
    try {
      const file = path.join(dir, 'c.json');
      await fs.writeFile(file, JSON.stringify([cdpCookie, { name: 'bad', value: 'x', domain: 'b.test' }, { name: 'empty', value: '', domain: 'a.test' }]));
      const engine = new BrowserEngine();
      const sent: any[] = [];
      (engine as any).currentContextId = 'C';
      (engine as any).bidi = {
        send: async (method: string, params: any) => {
          sent.push([method, params]);
          if (method === 'storage.setCookie' && params.cookie.name === 'bad') throw new Error('BiDi Error (unable to set cookie) in storage.setCookie: nope');
          return {};
        }
      };
      const res = await engine.loadCookies(file);
      assert.deepStrictEqual(res, { loaded: 2, failed: [{ name: 'bad', domain: 'b.test', error: 'BiDi Error (unable to set cookie) in storage.setCookie: nope' }] });
      assert.deepStrictEqual(sent[0], ['storage.setCookie', { cookie: { name: 'sid', value: { type: 'string', value: 'abc' }, domain: '.a.test', path: '/', httpOnly: true, secure: true, sameSite: 'lax' } }]);
      assert.ok(!sent.some(([m]) => m === 'script.evaluate'), 'no document.cookie fallback');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('saved files are private', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-cookietest-'));
    try {
      const file = path.join(dir, 'c.json');
      await fs.writeFile(file, '[]', { mode: 0o644 });
      const engine = new BrowserEngine();
      (engine as any).cdp = { send: async () => ({ cookies: [cdpCookie] }) };
      assert.deepStrictEqual(await engine.saveCookies(file), { path: file, count: 1 });
      assert.strictEqual((await fs.stat(file)).mode & 0o777, 0o600);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
