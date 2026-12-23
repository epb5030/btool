#!/usr/bin/env node
/**
 * Automated browser smoke test (#39): drives the real CLI against a real browser and a local
 * test server, covering the manual checklist in docs/handoff-2026-11-05.md.
 *
 *   node scripts/smoke.mjs --browser brave   [--binary /usr/bin/chromium]
 *   node scripts/smoke.mjs --browser firefox [--binary /usr/bin/firefox]
 *
 * BTOOL_BINARY works too. Everything runs on a private socket, log and temp folder, so it
 * neither touches nor needs a daemon that is already running. Exits 1 if any check fails.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const cli = path.join(root, 'bin', 'btool.js');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const browser = opt('--browser', 'brave');
const binary = opt('--binary', process.env.BTOOL_BINARY);
const bidi = browser !== 'brave';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'btool-smoke-'));
const downloads = path.join(work, 'downloads');
const env = {
  ...process.env,
  BTOOL_SOCKET: path.join(work, 'btool.sock'),
  BTOOL_LOG: path.join(work, 'daemon.log'),
  ...(binary ? { BTOOL_BINARY: binary } : {})
};

// ---- test site ----

const PAGE = `<!doctype html><title>btool smoke</title>
<h1>btool smoke heading</h1>
<label>Name <input id=name></label> <button id=go>Go</button> <p id=out></p>
<select id=sel><option value=1>One</option><option value=2>Two</option></select>
<button id=ask>Ask</button> <p id=answer></p>
<input type=file id=file>
<a id=pop href="/popup" target=_blank>Open popup</a>
<a id=dl href="/file.csv">Download CSV</a>
<div id=host></div>
<iframe id=frame src="/frame"></iframe>
<script>
  window.keys = [];
  document.addEventListener('keydown', (e) => keys.push(e.key));
  go.addEventListener('click', () => { out.textContent = 'clicked ' + document.querySelector('#name').value; });
  ask.addEventListener('click', () => { answer.textContent = 'confirm=' + confirm('Sure?'); });
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<button id=shadow-btn>Shadow button</button><span id=shadow-out></span>';
  shadow.querySelector('button').addEventListener('click', () => { shadow.querySelector('#shadow-out').textContent = 'shadow clicked'; });
  console.log('smoke-log');
  console.error('smoke-error');
  fetch('/api/data');
  fetch('/missing');
  setTimeout(() => { const d = document.createElement('p'); d.id = 'late'; d.textContent = 'Late text'; document.body.append(d); }, 400);
</script>`;

const server = http.createServer((req, res) => {
  const url = req.url ?? '/';
  if (url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'smoke=yes; Path=/' });
    return res.end(PAGE);
  }
  if (url === '/frame' || url === '/popup') res.setHeader('Content-Type', 'text/html');
  if (url === '/frame') return res.end('<label>Inner <input id=inner></label> <input type=file id=inner-file>');
  if (url === '/popup') return res.end('<title>Popup</title><p>Popup page</p>');
  if (url === '/api/data') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end('{"real":true}');
  }
  if (url === '/file.csv') {
    res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="smoke.csv"' });
    return res.end('a,b\n1,2\n');
  }
  res.writeHead(404);
  res.end('not found');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- helpers ----

function btool(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, ...args], { env, timeout: 90_000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: stdout + stderr });
    });
  });
}

async function ok(...args) {
  const r = await btool(...args);
  if (r.code !== 0) throw new Error(`btool ${args.join(' ')} exited ${r.code}:\n${r.out.trim()}`);
  return r.out;
}

async function evalJs(expr) {
  return (await ok('eval', expr)).trim();
}

function expect(cond, message) {
  if (!cond) throw new Error(message);
}

function includes(text, wanted, what) {
  expect(text.includes(wanted), `${what}: expected ${JSON.stringify(wanted)} in:\n${text.trim().slice(0, 1500)}`);
}

async function eventually(fn, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (Date.now() > until) throw err;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('btool-') && !f.startsWith('btool-smoke-')));
const results = [];
async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, pass: true });
    console.log(`  ok    ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    results.push({ name, pass: false });
    console.log(`  FAIL  ${name}\n${String(err?.message ?? err).replace(/^/gm, '        ')}`);
  }
}

// ---- checks ----

console.log(`btool smoke test: ${browser}${binary ? ` (${binary})` : ''}, site ${base}`);

let started = false;
await check('start on a free port', async () => {
  const out = await ok('start', '--browser', browser, '--headless', '--downloads', downloads);
  started = true;
  expect(/debugging port: \d+/.test(out), `no port in: ${out}`);
  includes(await ok('status'), `Active browser: ${browser}`, 'status');
});

if (started) {
  await check('navigate', async () => {
    await ok('navigate', `${base}/`);
    expect((await evalJs('document.title')) === 'btool smoke', 'wrong title');
  });

  await check('snapshot (text and a11y)', async () => {
    includes(await ok('snapshot'), 'btool smoke heading', 'snapshot');
    const a11y = await ok('snapshot', '--a11y');
    includes(a11y, 'heading', 'a11y snapshot');
    includes(a11y, 'Go', 'a11y snapshot');
  });

  await check('elements across shadow DOM and an iframe', async () => {
    const out = await ok('elements');
    includes(out, 'Shadow button', 'elements');
    includes(out, '(in shadow)', 'elements');
    includes(out, '(in iframe)', 'elements');
  });

  await check('real type, click and press', async () => {
    await ok('type', '#name', 'Ada');
    await ok('click', '#go');
    expect((await evalJs('document.querySelector("#out").textContent')) === 'clicked Ada', 'click did not run the handler');
    await ok('press', 'Enter', '--on', '#name');
    includes(await evalJs('keys.join(",")'), 'Enter', 'keys seen by the page');
  });

  await check('click inside a shadow root, fill inside an iframe', async () => {
    await ok('click', '#shadow-btn');
    expect((await evalJs('host.shadowRoot.querySelector("#shadow-out").textContent')) === 'shadow clicked', 'shadow click');
    await ok('fill', '#inner', 'framed');
    expect((await evalJs('frame.contentDocument.querySelector("#inner").value')) === 'framed', 'iframe fill');
  });

  await check('select', async () => {
    await ok('select', '#sel', 'Two');
    expect((await evalJs('sel.value')) === '2', 'select');
  });

  await check('wait conditions', async () => {
    await ok('wait', '#late', '--timeout', '5000');
    await ok('wait', '--text', 'Late text', '--timeout', '5000');
    await ok('wait', '--url', '127.0.0.1', '--timeout', '5000');
    await ok('wait', '--network-idle', '300', '--timeout', '10000');
    const gone = await btool('wait', '#never', '--timeout', '300');
    expect(gone.code !== 0, 'waiting for a missing element should time out');
  });

  await check('console and network capture', async () => {
    await eventually(async () => {
      includes(await ok('logs'), 'smoke-log', 'logs');
      includes(await ok('logs', '--errors'), 'smoke-error', 'logs --errors');
      const net = await ok('network');
      includes(net, '/api/data', 'network');
      includes(net, '[404] GET ' + base + '/missing', 'network');
    });
  });

  await check('screenshot and PDF', async () => {
    const shot = path.join(work, 'shot.png');
    await ok('screenshot', '-o', shot);
    expect(fs.readFileSync(shot).subarray(1, 4).toString() === 'PNG', 'not a PNG');
    const pdf = path.join(work, 'page.pdf');
    await ok('pdf', '-o', pdf);
    expect(fs.readFileSync(pdf).subarray(0, 5).toString() === '%PDF-', 'not a PDF');
  });

  await check('viewport', async () => {
    await ok('viewport', '800x600');
    expect((await evalJs('innerWidth + "x" + innerHeight')) === '800x600', 'viewport size');
    await ok('viewport', 'reset');
  });

  await check('dialogs are answered', async () => {
    await ok('click', '#ask');
    await eventually(async () => expect((await evalJs('answer.textContent')) === 'confirm=false', 'confirm not dismissed'));
    await ok('dialog', 'auto', 'off');
    await ok('click', '#ask');
    await eventually(async () => includes(await ok('dialog', 'list'), 'Sure?', 'dialog list'));
    await ok('dialog', 'accept');
    await eventually(async () => expect((await evalJs('answer.textContent')) === 'confirm=true', 'confirm not accepted'));
    await ok('dialog', 'auto', 'default');
  });

  await check('mock and block requests', async () => {
    await ok('mock', '*/api/data', '--body', '{"mocked":true}');
    expect((await evalJs('fetch("/api/data").then(r => r.text())')) === '{"mocked":true}', 'mock');
    await ok('block', '/api/');
    expect((await evalJs('fetch("/api/data").then(() => "through", () => "blocked")')) === 'blocked', 'block');
    await ok('unroute', '--all');
    expect((await evalJs('fetch("/api/data").then(r => r.text())')) === '{"real":true}', 'unroute');
  });

  await check('upload, also inside an iframe', async () => {
    const file = path.join(work, 'upload.txt');
    fs.writeFileSync(file, 'upload me');
    await ok('upload', '#file', file);
    expect((await evalJs('file.files[0].name + ":" + file.files[0].size')) === 'upload.txt:9', 'upload');
    await ok('upload', '#inner-file', file);
    expect((await evalJs('frame.contentDocument.querySelector("#inner-file").files[0].name')) === 'upload.txt', 'upload inside an iframe');
  });

  await check('download', async () => {
    await ok('click', '#dl');
    const out = await ok('wait', '--download', '--timeout', '15000');
    includes(out, 'smoke.csv', 'wait --download');
    expect(fs.readFileSync(path.join(downloads, 'smoke.csv'), 'utf8') === 'a,b\n1,2\n', 'downloaded file');
  });

  await check('cookies round trip', async () => {
    includes(await ok('cookies', 'get'), 'smoke', 'cookies get');
    const file = path.join(work, 'cookies.json');
    await ok('cookies', 'save', file);
    expect((fs.statSync(file).mode & 0o777) === 0o600, 'cookie file is not 0600');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).some((c) => c.name === 'smoke'), 'saved cookies');
    includes(await ok('cookies', 'load', file), '1', 'cookies load');
  });

  await check('tabs and popups', async () => {
    await ok('click', '#pop');
    await eventually(async () => includes(await ok('tabs'), '/popup', 'tabs'));
    await ok('tab', '2');
    await eventually(async () => expect((await evalJs('location.pathname')) === '/popup', 'popup tab'));
    await ok('tab', 'close');
    await ok('tab', '1');
    expect(!(await ok('tabs')).includes('/popup'), 'popup tab still open');
    expect((await evalJs('document.title')) === 'btool smoke', 'back on the first tab');
  });

  await check('exec', async () => {
    expect((await ok('exec', 'echo smoke-exec')).includes('smoke-exec'), 'exec output');
  });
}

await check('stop leaves nothing behind', async () => {
  await ok('stop');
  const status = await btool('status');
  expect(!status.out.includes('Active browser:'), `still running: ${status.out}`);
  expect(!fs.existsSync(env.BTOOL_SOCKET), 'socket left behind');
  await eventually(async () => {
    const left = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('btool-') && !f.startsWith('btool-smoke-') && !tmpBefore.has(f));
    expect(left.length === 0, `temp dirs left behind: ${left.join(', ')}`);
  });
});

server.close();
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} checks passed on ${browser}${bidi ? ' (WebDriver BiDi)' : ' (CDP)'}`);
if (failed.length) {
  console.log(`Daemon log (${env.BTOOL_LOG}):\n${fs.existsSync(env.BTOOL_LOG) ? fs.readFileSync(env.BTOOL_LOG, 'utf8').split('\n').slice(-40).join('\n') : '(none)'}`);
}
fs.rmSync(work, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
