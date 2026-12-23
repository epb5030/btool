import { describe, test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserEngine } from '../../dist/engine/browser.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type/Page >>\n%%EOF');

function engineWith(kind: 'cdp' | 'bidi', reply: (method: string) => any) {
  const engine = new BrowserEngine();
  const sent: any[] = [];
  (engine as any)[kind] = { send: async (method: string, params: any) => { sent.push([method, params]); return reply(method); }, close() {} };
  if (kind === 'bidi') (engine as any).currentContextId = 'C';
  return { engine, sent };
}

describe('PDF (#43)', () => {
  test('Brave: Page.printToPDF in inches; the file is written and its pages counted', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btool-pdftest-'));
    try {
      const { engine, sent } = engineWith('cdp', () => ({ data: PDF.toString('base64') }));
      const file = path.join(dir, 'p.pdf');
      const res = await engine.savePdf(file, { format: 'A4', landscape: true, printBackground: true });
      assert.deepStrictEqual(sent, [['Page.printToPDF', { landscape: true, printBackground: true, paperWidth: 8.27, paperHeight: 11.69 }]]);
      assert.deepStrictEqual(res, { path: file, bytes: PDF.length, pages: 2 });
      assert.deepStrictEqual(await fs.readFile(file), PDF);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('Zen/Firefox: browsingContext.print in centimetres, Letter portrait by default', async () => {
    const { engine, sent } = engineWith('bidi', () => ({ data: PDF.toString('base64') }));
    const res = await engine.savePdf();
    assert.deepStrictEqual(sent, [['browsingContext.print', { context: 'C', orientation: 'portrait', background: false, page: { width: 21.59, height: 27.94 } }]]);
    assert.strictEqual(res.temporary, true);
    assert.match(path.basename(path.dirname(res.path)), /^btool-shots-/);
    await engine.close();
    await assert.rejects(fs.stat(res.path), { code: 'ENOENT' });
  });

  test('a bad format and headful Brave are explained', async () => {
    const { engine } = engineWith('cdp', () => { throw new Error('CDP Error (-32000) in Page.printToPDF: PrintToPDF is not implemented'); });
    await assert.rejects(engine.savePdf(undefined, { format: 'A9' }), /Unknown paper format 'A9': use A4, A3/);
    await assert.rejects(engine.savePdf(), /only save PDFs when headless/);
  });
});
