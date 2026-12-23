import { describe, test, before, after } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../dist/mcp/server.js';
import { DaemonBackend, InProcessBackend } from '../../dist/mcp/backend.js';
import { DaemonClient, probeDaemon } from '../../dist/daemon/client.js';
import { DaemonServer } from '../../dist/daemon/server.js';

/** A backend that records requests and answers from a table. */
function fakeBackend(answers: Record<string, any> = {}, up = true) {
  const requests: Array<{ action: string; payload?: any; timeoutMs?: number }> = [];
  return {
    requests,
    backend: {
      mode: 'daemon' as const,
      async send(req: any, timeoutMs?: number) {
        requests.push({ ...req, timeoutMs });
        const a = answers[req.action];
        if (a instanceof Error) throw a;
        return a ?? { success: true, data: {} };
      },
      async isUp() { return up; },
      async close() {}
    }
  };
}

async function connect(backend: any): Promise<Client> {
  const server = createMcpServer(backend);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientT);
  return client;
}

function body(res: any): any {
  return JSON.parse(res.content[0].text);
}

describe('MCP tools go through the backend', () => {
  test('cookies and status tools exist alongside the browser tools', async () => {
    const client = await connect(fakeBackend().backend);
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['browser_start', 'browser_navigate', 'system_exec', 'browser_status',
      'browser_cookies_get', 'browser_cookies_save', 'browser_cookies_load', 'browser_stop']) {
      assert.ok(names.includes(n), `missing ${n}`);
    }
  });

  test('arguments become daemon requests, with defaults applied', async () => {
    const { backend, requests } = fakeBackend();
    const client = await connect(backend);
    await client.callTool({ name: 'browser_start', arguments: { browser: 'brave' } });
    assert.deepStrictEqual(requests[0].payload, { browser: 'brave', headless: true, profile: undefined, port: undefined, restart: false, downloadDir: undefined, binary: undefined });
    await client.callTool({ name: 'browser_click', arguments: { target: '3', waitForMs: 5000 } });
    assert.deepStrictEqual(requests[1].payload, { selector: '3', waitForMs: 5000, button: undefined, clickCount: undefined, force: undefined, method: undefined });
    assert.strictEqual(requests[1].timeoutMs, 120000 + 5000, 'the round trip allows for the post-click wait');
    await client.callTool({ name: 'browser_cookies_save', arguments: { path: 'c.json' } });
    // Relative paths are resolved in the MCP server's cwd, not the shared daemon's.
    assert.deepStrictEqual(requests[2], { action: 'cookies-save', payload: { path: path.resolve('c.json') }, timeoutMs: 120000 });
  });

  test('browser_start sends this process\'s BTOOL_BINARY and BTOOL_DOWNLOADS, not the daemon\'s', async () => {
    const saved = { bin: process.env.BTOOL_BINARY, dl: process.env.BTOOL_DOWNLOADS };
    process.env.BTOOL_BINARY = '/opt/ff/firefox';
    process.env.BTOOL_DOWNLOADS = 'dl-here';
    try {
      const { backend, requests } = fakeBackend();
      const client = await connect(backend);
      await client.callTool({ name: 'browser_start', arguments: { browser: 'zen' } });
      assert.strictEqual(requests[0].payload.binary, '/opt/ff/firefox');
      assert.strictEqual(requests[0].payload.downloadDir, path.resolve('dl-here'));
      await client.callTool({ name: 'browser_start', arguments: { browser: 'zen', downloadDir: 'mine' } });
      assert.strictEqual(requests[1].payload.downloadDir, path.resolve('mine'), 'an explicit downloadDir wins');
    } finally {
      for (const [k, v] of [['BTOOL_BINARY', saved.bin], ['BTOOL_DOWNLOADS', saved.dl]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test('system_exec defaults cwd to the MCP server\'s and has no round-trip timeout', async () => {
    const { backend, requests } = fakeBackend({ exec: { success: true, data: { exitCode: 0, stdout: 'x', stderr: '' } } });
    const client = await connect(backend);
    const res = await client.callTool({ name: 'system_exec', arguments: { command: 'true' } });
    assert.deepStrictEqual(requests[0].payload, { command: 'true', cwd: process.cwd(), timeoutMs: undefined });
    assert.strictEqual(requests[0].timeoutMs, 0);
    assert.strictEqual(body(res).stdout, 'x');
  });

  test('daemon errors and thrown errors come back as isError', async () => {
    const { backend } = fakeBackend({
      navigate: { success: false, error: 'No active browser connection' },
      snapshot: new Error('socket gone')
    });
    const client = await connect(backend);
    const a: any = await client.callTool({ name: 'browser_navigate', arguments: { url: 'x' } });
    assert.strictEqual(a.isError, true);
    assert.strictEqual(body(a).error, 'No active browser connection');
    const b: any = await client.callTool({ name: 'browser_snapshot', arguments: {} });
    assert.strictEqual(b.isError, true);
    assert.strictEqual(body(b).error, 'socket gone');
  });

  test('browser_snapshot with a11y returns the tree as text; browser_tabs maps actions', async () => {
    const { backend, requests } = fakeBackend({
      snapshot: { success: true, data: { title: 'T', url: 'u', text: '- main\n  - button "Go" [1]', count: 2, truncated: false } },
      tabs: { success: true, data: { tabs: [{ index: 1, id: 'A', url: 'u', title: 'T', active: true }], followPopups: false } }
    });
    const client = await connect(backend);
    const a: any = await client.callTool({ name: 'browser_snapshot', arguments: { a11y: true } });
    assert.strictEqual(a.content[0].text, 'T — u\n\n- main\n  - button "Go" [1]');
    assert.deepStrictEqual(requests[0].payload, { a11y: true });

    const l: any = await client.callTool({ name: 'browser_tabs', arguments: {} });
    assert.strictEqual(body(l).tabs[0].id, 'A');
    await client.callTool({ name: 'browser_tabs', arguments: { action: 'switch', tab: 2 } });
    await client.callTool({ name: 'browser_tabs', arguments: { action: 'new', url: 'https://x/' } });
    await client.callTool({ name: 'browser_tabs', arguments: { action: 'follow', follow: true } });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(requests.slice(1).map((r) => [r.action, r.payload ?? null]))), [
      ['tabs', null],
      ['tab', { op: 'switch', ref: 2 }],
      ['tab', { op: 'new', url: 'https://x/' }],
      ['tab', { op: 'follow', follow: true }]
    ]);
  });

  test('log and network filters go to the daemon, so clear drops only what is returned', async () => {
    const { backend, requests } = fakeBackend({ logs: { success: true, data: [{ level: 'error', text: 'x' }] } });
    const client = await connect(backend);
    const res: any = await client.callTool({ name: 'browser_get_logs', arguments: { errorsOnly: true, clear: true } });
    assert.strictEqual(body(res).count, 1);
    await client.callTool({ name: 'browser_get_network', arguments: { failedOnly: true } });
    assert.deepStrictEqual(requests.map((r) => [r.action, r.payload]), [
      ['logs', { clear: true, errorsOnly: true }],
      ['network', { clear: false, failedOnly: true }]
    ]);
  });

  test('browser_screenshot returns the image as image content, not base64 in JSON', async () => {
    const { backend, requests } = fakeBackend({ screenshot: { success: true, data: { path: '/t/s.png', width: 3, height: 2, base64: 'QUJD' } } });
    const client = await connect(backend);
    const res: any = await client.callTool({ name: 'browser_screenshot', arguments: { fullPage: true } });
    assert.deepStrictEqual(requests[0].payload, { path: undefined, fullPage: true, selector: undefined, includeData: true });
    assert.deepStrictEqual(res.content[0], { type: 'image', data: 'QUJD', mimeType: 'image/png' });
    const info = JSON.parse(res.content[1].text);
    assert.strictEqual(info.path, '/t/s.png');
    assert.strictEqual(info.width, 3);
    assert.strictEqual(info.base64, undefined);

    const pathOnly: any = await client.callTool({ name: 'browser_screenshot', arguments: { inline: false } });
    assert.strictEqual(requests[1].payload.includeData, false);
    assert.strictEqual(pathOnly.content.length, 1);
    assert.strictEqual(pathOnly.content[0].type, 'text');
  });

  test('browser_status does not start a daemon when none is running', async () => {
    const { backend, requests } = fakeBackend({}, false);
    const client = await connect(backend);
    const res = await client.callTool({ name: 'browser_status', arguments: {} });
    assert.strictEqual(body(res).daemon, 'not running');
    assert.strictEqual(requests.length, 0);
  });
});

describe('MCP shares the daemon with the CLI', () => {
  let dir: string;
  const saved = { socket: process.env.BTOOL_SOCKET, log: process.env.BTOOL_LOG };
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'btool-mcptest-'));
    process.env.BTOOL_LOG = path.join(dir, 'daemon.log');
  });
  after(() => {
    for (const [k, v] of Object.entries({ BTOOL_SOCKET: saved.socket, BTOOL_LOG: saved.log })) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a daemon the MCP server spawned is stopped when it closes', async () => {
    const socket = path.join(dir, 'spawned.sock');
    process.env.BTOOL_SOCKET = socket;
    const backend = new DaemonBackend(() => {});
    const client = await connect(backend);
    const res = await client.callTool({ name: 'system_exec', arguments: { command: 'echo shared', cwd: '/' } });
    assert.strictEqual(body(res).stdout, 'shared');
    // The CLI sees the same daemon.
    assert.strictEqual(await probeDaemon(socket), 'running');
    assert.strictEqual((await DaemonClient.send({ action: 'status' })).data.socket, socket);
    const status = body(await client.callTool({ name: 'browser_status', arguments: {} }));
    assert.strictEqual(status.mode, 'daemon');
    assert.strictEqual(status.socket, socket);

    await backend.close();
    for (let i = 0; i < 50 && fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(await probeDaemon(socket), 'absent');
  });

  test('a daemon the user started after ours was stopped is left alone', async () => {
    const socket = path.join(dir, 'replaced.sock');
    process.env.BTOOL_SOCKET = socket;
    const backend = new DaemonBackend(() => {});
    const client = await connect(backend);
    await client.callTool({ name: 'system_exec', arguments: { command: 'true' } });
    // Ours is stopped (browser_stop, or `btool stop`), and the user starts their own.
    await DaemonClient.send({ action: 'stop' });
    for (let i = 0; i < 50 && fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
    // Theirs runs in its own process, as `btool start` would.
    assert.strictEqual((await DaemonClient.ensureRunning({ sweep: false })).spawned, true);
    try {
      await backend.close();
      // A stop would take a moment to land: give it time before checking.
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(await probeDaemon(socket), 'running');
    } finally {
      if ((await probeDaemon(socket)) === 'running') await DaemonClient.send({ action: 'stop' });
      for (let i = 0; i < 50 && fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
    }
  });

  test('after the daemon is stopped from the CLI, the next tool call spawns a fresh one', async () => {
    const socket = path.join(dir, 'restopped.sock');
    process.env.BTOOL_SOCKET = socket;
    const backend = new DaemonBackend(() => {});
    const client = await connect(backend);
    await client.callTool({ name: 'system_exec', arguments: { command: 'true' } });
    await DaemonClient.send({ action: 'stop' });
    for (let i = 0; i < 50 && fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
    try {
      const res = await client.callTool({ name: 'system_exec', arguments: { command: 'echo again', cwd: '/' } });
      assert.strictEqual(res.isError, undefined, JSON.stringify(res.content));
      assert.strictEqual(body(res).stdout, 'again');
      // The new daemon is ours too, so closing stops it.
      await backend.close();
      for (let i = 0; i < 50 && fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(await probeDaemon(socket), 'absent');
    } finally {
      if ((await probeDaemon(socket)) === 'running') await DaemonClient.send({ action: 'stop' });
    }
  });

  test('after the daemon crashes, the next call spawns a new one and succeeds', async () => {
    const socket = path.join(dir, 'crashed.sock');
    process.env.BTOOL_SOCKET = socket;
    const backend = new DaemonBackend(() => {});
    const client = await connect(backend);
    await client.callTool({ name: 'system_exec', arguments: { command: 'true' } });
    const first = (await DaemonClient.send({ action: 'status' })).data.pid;
    process.kill(first, 'SIGKILL');
    for (let i = 0; i < 50 && (await probeDaemon(socket)) === 'running'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fs.existsSync(socket), 'a SIGKILLed daemon leaves its socket behind');

    const res: any = await client.callTool({ name: 'system_exec', arguments: { command: 'echo again' } });
    assert.strictEqual(res.isError, undefined, JSON.stringify(res));
    assert.strictEqual(body(res).stdout, 'again');
    const second = (await DaemonClient.send({ action: 'status' })).data.pid;
    assert.notStrictEqual(second, first);

    // The replacement is ours too, so it is stopped on close.
    await backend.close();
    for (let i = 0; i < 50 && fs.existsSync(socket); i++) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(await probeDaemon(socket), 'absent');
  });

  test('a daemon that was already running is left alone', async () => {
    const socket = path.join(dir, 'existing.sock');
    process.env.BTOOL_SOCKET = socket;
    const daemon = new DaemonServer({ socket });
    await daemon.start();
    try {
      const backend = new DaemonBackend(() => {});
      const client = await connect(backend);
      await client.callTool({ name: 'system_exec', arguments: { command: 'true' } });
      await backend.close();
      assert.strictEqual(await probeDaemon(socket), 'running');
    } finally {
      await daemon.cleanup();
    }
  });

  test('a standalone server never touches the shared socket', async () => {
    const socket = path.join(dir, 'shared.sock');
    process.env.BTOOL_SOCKET = socket;
    const daemon = new DaemonServer({ socket });
    await daemon.start();
    try {
      const backend = new InProcessBackend();
      const client = await connect(backend);
      const res = await client.callTool({ name: 'browser_status', arguments: {} });
      assert.strictEqual(body(res).mode, 'standalone');
      assert.strictEqual(body(res).pid, process.pid);
      await backend.close();
      assert.strictEqual(await probeDaemon(socket), 'running', 'the shared daemon\'s socket must survive');
    } finally {
      await daemon.cleanup();
    }
  });
});
