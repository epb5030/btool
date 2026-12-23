import { describe, test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DownloadTracker, firefoxDownloadPrefs, uniquePath } from '../../dist/engine/downloads.js';
import { BrowserEngine } from '../../dist/engine/browser.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'btool-dltest-'));
}

describe('downloads (#44)', () => {
  test('uniquePath numbers taken names and keeps the file inside the folder', () => {
    const dir = tempDir();
    try {
      assert.strictEqual(uniquePath(dir, 'a.csv'), path.join(dir, 'a.csv'));
      fs.writeFileSync(path.join(dir, 'a.csv'), '');
      fs.writeFileSync(path.join(dir, 'a (1).csv'), '');
      assert.strictEqual(uniquePath(dir, 'a.csv'), path.join(dir, 'a (2).csv'));
      assert.strictEqual(uniquePath(dir, '../../etc/passwd'), path.join(dir, '.._.._etc_passwd'));
      assert.strictEqual(uniquePath(dir, '..'), path.join(dir, 'download'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Firefox prefs: the folder, no prompt; values are escaped', () => {
    const prefs = firefoxDownloadPrefs('/tmp/a "b"');
    assert.match(prefs, /user_pref\("browser.download.dir", "\/tmp\/a \\"b\\""\);/);
    assert.match(prefs, /user_pref\("browser.download.folderList", 2\);/);
    assert.match(prefs, /user_pref\("browser.download.always_ask_before_handling_new_types", false\);/);
  });

  test('each wait reports the next finished download once; canceled ones count too', () => {
    const t = new DownloadTracker('/nowhere');
    t.begin('1', 'u1', 'a.txt');
    t.begin('2', 'u2', 'b.txt');
    assert.strictEqual(t.take(), undefined, 'nothing finished yet');
    t.cancel('2');
    t.complete('1', '/nowhere/a.txt');
    assert.strictEqual(t.take()?.id, '1');
    assert.strictEqual(t.take()?.state, 'canceled');
    assert.strictEqual(t.take(), undefined);
  });

  test('folder fallback: new files only, not .part or what was there before', () => {
    const dir = tempDir();
    try {
      fs.writeFileSync(path.join(dir, 'old.txt'), 'x');
      const t = new DownloadTracker(dir);
      t.snapshotFolder();
      fs.writeFileSync(path.join(dir, 'new.zip'), 'zip');
      fs.writeFileSync(path.join(dir, 'new.zip.part'), '');
      fs.writeFileSync(path.join(dir, 'other.bin.part'), '');
      t.scanFolder();
      assert.strictEqual(t.take(), undefined, 'still downloading');
      fs.rmSync(path.join(dir, 'new.zip.part'));
      t.scanFolder();
      const d = t.take();
      assert.strictEqual(d?.path, path.join(dir, 'new.zip'));
      assert.strictEqual(d?.bytes, 3);
      t.scanFolder();
      assert.strictEqual(t.take(), undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Brave: allowAndName into the folder; a finished GUID file is renamed to its suggested name', async () => {
    const dir = tempDir();
    try {
      const engine = new BrowserEngine();
      const handlers: Record<string, (p: any) => void> = {};
      const sent: any[] = [];
      (engine as any).cdp = { on: (e: string, fn: any) => { handlers[e] = fn; }, send: async (m: string, p: any, o: any) => { sent.push([m, p, o]); return {}; } };
      (engine as any).downloads = new DownloadTracker(dir);
      (engine as any).browserRunning = true;
      await (engine as any).watchCdpDownloads();
      assert.deepStrictEqual(sent, [['Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dir, eventsEnabled: true }, { browserLevel: true }]]);
      fs.writeFileSync(path.join(dir, 'report.pdf'), 'old');
      handlers['Browser.downloadWillBegin']({ guid: 'g1', url: 'https://a/r', suggestedFilename: 'report.pdf' });
      fs.writeFileSync(path.join(dir, 'g1'), 'new pdf');
      handlers['Browser.downloadProgress']({ guid: 'g1', state: 'completed', receivedBytes: 7, totalBytes: 7 });
      Object.defineProperty(engine, 'isActive', { get: () => true });
      const d = await engine.waitForDownload(2000);
      assert.strictEqual(d.path, path.join(dir, 'report (1).pdf'));
      assert.strictEqual(fs.readFileSync(d.path!, 'utf8'), 'new pdf');
      assert.strictEqual(d.bytes, 7);
      assert.strictEqual(d.url, 'https://a/r');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Zen/Firefox: downloadEnd gives the path; a canceled download is an error; timeouts name what is pending', async () => {
    const engine = new BrowserEngine();
    const handlers: Record<string, (p: any) => void> = {};
    (engine as any).bidi = { on: (e: string, fn: any) => { handlers[e] = fn; }, send: async () => ({}) };
    (engine as any).downloads = new DownloadTracker('/nowhere');
    Object.defineProperty(engine, 'isActive', { get: () => true });
    await (engine as any).watchBiDiDownloads();
    handlers['browsingContext.downloadWillBegin']({ navigation: 'n1', url: 'https://a/x.zip', suggestedFilename: 'x.zip' });
    handlers['browsingContext.downloadEnd']({ navigation: 'n1', status: 'complete', filepath: '/nowhere/x.zip' });
    assert.strictEqual((await engine.waitForDownload(1000)).path, '/nowhere/x.zip');
    handlers['browsingContext.downloadWillBegin']({ navigation: 'n2', url: 'https://a/y.zip', suggestedFilename: 'y.zip' });
    await assert.rejects(engine.waitForDownload(200), /No download finished within 200ms; still downloading: y\.zip/);
    handlers['browsingContext.downloadEnd']({ navigation: 'n2', status: 'canceled' });
    await assert.rejects(engine.waitForDownload(1000), /download of y\.zip \(https:\/\/a\/y\.zip\) was canceled/);
  });
});
