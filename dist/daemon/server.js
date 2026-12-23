import * as net from 'node:net';
import * as fs from 'node:fs';
import { BrowserEngine } from '../engine/browser.js';
import { ShellRunner } from '../engine/shell.js';
import { socketPath } from './paths.js';
import { probeDaemon } from './client.js';
export { socketPath };
/** Actions that run in the current tab's page, so an open dialog there blocks them. */
const PAGE_ACTIONS = new Set(['navigate', 'evaluate', 'click', 'fill', 'type', 'press', 'hover', 'select', 'scroll', 'snapshot', 'screenshot', 'elements', 'wait-for', 'viewport', 'pdf', 'upload']);
export function describeDialog(d) {
    return `${d.type} dialog ${JSON.stringify(d.message)}`;
}
/**
 * An error message as the daemon log records it: its first line, with quoted text (which can be
 * a value typed into a field, page text or a script) replaced by "…", URLs cut to their origin,
 * and capped in length.
 */
export function redactError(error) {
    const line = String(error ?? '').split('\n')[0];
    // A page script's exception message is page or script text: keep only its type.
    const script = /^(Page script error: )(?:(?:Uncaught )?([A-Za-z]*Error|DOMException)\b)?/.exec(line);
    if (script)
        return `${script[1]}${script[2] ?? 'exception'}: …`;
    const redacted = line
        .replace(/"(?:[^"\\]|\\.)*"/g, '"…"')
        // Single quotes only as quotes, not apostrophes ("isn't", "it's").
        .replace(/(?<![\p{L}\p{N}])'(?:[^'\\]|\\.)*'(?![\p{L}\p{N}])/gu, "'…'")
        .replace(/`(?:[^`\\]|\\.)*`/g, '`…`')
        // A URL's path and query can carry tokens (e.g. "Navigation to <url> failed"): keep the origin only
        // (no user:password@ either).
        .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s/?#@]+)\S*/gi, '$1$2/…');
    return redacted.length > 200 ? `${redacted.slice(0, 199)}…` : redacted;
}
export class DaemonServer {
    engine = new BrowserEngine();
    server = null;
    stopping = false;
    socket;
    log;
    constructor(options = {}) {
        this.socket = options.socket ?? socketPath();
        this.log = options.log ?? (() => { });
        this.engine.onBrowserLost = (reason) => this.log(`browser lost: ${reason}; session cleaned up`);
    }
    /** Stop listening and remove the socket file; already-open connections can still be answered. */
    releaseSocket() {
        // Only a server that listened owns the socket file. An in-process server (MCP --standalone)
        // must not remove the shared daemon's socket.
        if (!this.server)
            return;
        this.server.close();
        this.server = null;
        try {
            fs.unlinkSync(this.socket);
        }
        catch {
            // already gone
        }
    }
    async start() {
        // Never take over a socket another daemon is still answering on; only clear a stale one.
        const state = await probeDaemon(this.socket);
        if (state === 'running' || state === 'unresponsive') {
            throw new Error(`Another btool daemon is already listening on ${this.socket}`);
        }
        if (state === 'stale') {
            try {
                fs.unlinkSync(this.socket);
            }
            catch {
                // ignore
            }
        }
        this.server = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', async (chunk) => {
                buffer += chunk.toString();
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    if (!line.trim())
                        continue;
                    try {
                        const req = JSON.parse(line);
                        if (this.stopping && req.action !== 'stop') {
                            socket.write(JSON.stringify({ success: false, error: 'Daemon is shutting down; run the command again' }) + '\n');
                            continue;
                        }
                        if (req.action === 'stop') {
                            // Stop taking new work *before* answering, so a `start` issued right after
                            // `stop` finds no socket and spawns a fresh daemon instead of reaching this one.
                            this.stopping = true;
                            this.releaseSocket();
                        }
                        const started = Date.now();
                        const res = await this.handle(req);
                        if (req.action !== 'status')
                            this.log(`${req.action} ${res.success ? 'ok' : `failed: ${redactError(res.error)}`} (${Date.now() - started}ms)`);
                        socket.write(JSON.stringify(res) + '\n', () => {
                            if (req.action === 'stop')
                                void this.shutdown();
                        });
                    }
                    catch (err) {
                        socket.write(JSON.stringify({ success: false, error: err.message }) + '\n');
                    }
                }
            });
        });
        // The daemon runs `exec` (arbitrary shell commands), so only this user may connect,
        // whatever the umask. The socket file is created inside listen(), so a umask of 0177
        // set around that call makes it 0600 from the start; chmod afterwards as a backstop.
        await new Promise((resolve, reject) => {
            this.server.once('error', (err) => {
                this.server = null; // never listened, so the socket file (if any) isn't ours to remove
                reject(err);
            });
            const previous = process.umask(0o177);
            try {
                this.server.listen(this.socket, () => {
                    this.server.removeAllListeners('error');
                    resolve();
                });
            }
            finally {
                process.umask(previous);
            }
        });
        fs.chmodSync(this.socket, 0o600);
        this.log(`listening on ${this.socket} (pid ${process.pid})`);
    }
    /** Run one request against the browser engine. Errors come back as `{ success: false }`. */
    async handle(req) {
        // A download wait doesn't touch the page, so an open dialog doesn't block it.
        if (!PAGE_ACTIONS.has(req.action) || (req.action === 'wait-for' && req.payload?.download))
            return this.dispatch(req);
        // A dialog left open (dialog mode manual) blocks the page: refuse rather than hang.
        const blocking = this.engine.blockingDialog();
        if (blocking) {
            return { success: false, error: `A ${describeDialog(blocking)} is open in this tab. Answer it first: btool dialog accept [text] | dismiss (MCP: browser_dialog).` };
        }
        // A command that opens one (a click on a confirm button) can't finish until it is answered,
        // so return as soon as it opens; the command's own result arrives later and is dropped.
        const opened = this.engine.nextDialog();
        const work = this.dispatch(req);
        try {
            const first = await Promise.race([work, opened.promise.then((dialog) => ({ dialog }))]);
            if ('dialog' in first && !('success' in first)) {
                work.catch(() => { });
                return { success: true, data: { dialogOpened: true }, dialog: first.dialog };
            }
            return first;
        }
        finally {
            opened.cancel();
        }
    }
    async dispatch(req) {
        try {
            switch (req.action) {
                case 'start': {
                    const { browser = 'zen', headless = true, profile, port, restart = false, viewport, downloadDir, binary } = req.payload || {};
                    const restarted = restart && this.engine.isActive;
                    // The client's choice only: this daemon's own environment may date from an earlier start.
                    await this.engine.launch({ browser, headless, profile, port, restart, downloadDir, binary: binary || null });
                    if (viewport) {
                        try {
                            await this.engine.setViewport(viewport);
                        }
                        catch (err) {
                            // A start that reports failure must not leave the browser running.
                            await this.engine.close();
                            throw err;
                        }
                    }
                    const actualPort = this.engine.debugPort;
                    return { success: true, data: { browser, port: actualPort, restarted, message: `${restarted ? 'Restarted' : 'Launched'} ${browser} (debugging port ${actualPort})` } };
                }
                case 'navigate': {
                    await this.engine.navigate(req.payload.url);
                    return { success: true, data: { url: req.payload.url } };
                }
                case 'evaluate': {
                    const result = await this.engine.evaluate(req.payload.expression);
                    return { success: true, data: result };
                }
                case 'click': {
                    const waitForMs = Number(req.payload.waitForMs) || 0;
                    const { method, button, clickCount, force } = req.payload;
                    await this.engine.click(req.payload.selector, waitForMs, { method, button, clickCount, force });
                    return { success: true, data: { clicked: req.payload.selector, waitForMs, method: method ?? 'mouse' } };
                }
                case 'tabs': {
                    return { success: true, data: { tabs: await this.engine.listTabs(), followPopups: this.engine.followPopups } };
                }
                case 'tab': {
                    const { op, ref, url, follow } = req.payload || {};
                    switch (op) {
                        case 'switch':
                            if (ref === undefined)
                                return { success: false, error: 'tab switch needs a tab number or id' };
                            return { success: true, data: { current: await this.engine.switchTab(ref) } };
                        case 'new':
                            return { success: true, data: { current: await this.engine.newTab(url) } };
                        case 'close':
                            return { success: true, data: await this.engine.closeTab(ref) };
                        case 'follow':
                            this.engine.followPopups = Boolean(follow);
                            return { success: true, data: { followPopups: this.engine.followPopups } };
                        default:
                            return { success: false, error: `Unknown tab operation '${op}'. Use switch, new, close or follow.` };
                    }
                }
                case 'hover': {
                    await this.engine.hover(req.payload.selector, { force: req.payload.force });
                    return { success: true, data: { hovered: req.payload.selector } };
                }
                case 'type': {
                    const { selector, text, clear, delayMs } = req.payload || {};
                    if (typeof text !== 'string')
                        return { success: false, error: 'type needs text' };
                    const res = await this.engine.type(selector ?? null, text, { clear, delayMs });
                    return { success: true, data: { typed: text.length, selector, ...res } };
                }
                case 'press': {
                    const { key, selector } = req.payload || {};
                    if (!key)
                        return { success: false, error: 'press needs a key' };
                    await this.engine.press(key, selector);
                    return { success: true, data: { pressed: key } };
                }
                case 'select': {
                    const { selector, values } = req.payload || {};
                    const res = await this.engine.select(selector, Array.isArray(values) ? values : [values]);
                    return { success: true, data: res };
                }
                case 'scroll': {
                    const res = await this.engine.scroll(req.payload || {});
                    return { success: true, data: res };
                }
                case 'fill': {
                    const result = await this.engine.fill(req.payload.selector, req.payload.value);
                    return { success: true, data: { filled: req.payload.selector, ...result } };
                }
                case 'snapshot': {
                    if (req.payload?.a11y) {
                        const { tree, ...rest } = await this.engine.getA11ySnapshot();
                        return { success: true, data: req.payload?.json ? { ...rest, tree } : rest };
                    }
                    const data = await this.engine.getSnapshot();
                    return { success: true, data };
                }
                case 'screenshot': {
                    const { path: target, fullPage, selector, includeData } = req.payload || {};
                    // Returned inline with no path asked for: no file is needed (#38).
                    const save = !(includeData && !target);
                    const { base64, ...shot } = await this.engine.captureScreenshot(target, { fullPage, selector, save });
                    // The image is already on disk; only send it back when asked (MCP shows it inline).
                    return { success: true, data: includeData ? { ...shot, base64 } : shot };
                }
                case 'elements': {
                    const items = await this.engine.tagElements();
                    return { success: true, data: items };
                }
                case 'cookies-get': {
                    const cookies = await this.engine.getCookies();
                    return { success: true, data: cookies };
                }
                case 'cookies-save': {
                    const saved = await this.engine.saveCookies(req.payload.path);
                    return { success: true, data: saved };
                }
                case 'cookies-load': {
                    return { success: true, data: await this.engine.loadCookies(req.payload.path) };
                }
                case 'logs': {
                    const logs = this.engine.getLogs(Boolean(req.payload?.clear), Boolean(req.payload?.errorsOnly));
                    return { success: true, data: logs };
                }
                case 'network': {
                    const events = this.engine.getNetwork(Boolean(req.payload?.clear), Boolean(req.payload?.failedOnly));
                    return { success: true, data: events };
                }
                case 'exec': {
                    const { command, cwd, timeoutMs } = req.payload || {};
                    const res = await ShellRunner.run(command, { cwd, timeoutMs });
                    return { success: true, data: res };
                }
                case 'status': {
                    return { success: true, data: { activeBrowser: this.engine.activeBrowser, port: this.engine.debugPort, pid: process.pid, socket: this.socket, lost: this.engine.lostReason, dialogs: this.engine.pendingDialogs(), dialogMode: this.engine.dialogSettings.mode, downloadDir: this.engine.downloadDir, downloads: this.engine.listDownloads().filter((d) => d.state === 'complete').length } };
                }
                case 'wait-for': {
                    const { selector, gone, text, url, networkIdleMs, download, timeout = 30000 } = req.payload || {};
                    if (download)
                        return { success: true, data: { condition: 'download', download: await this.engine.waitForDownload(timeout), waited: true } };
                    const result = await this.engine.waitFor({ selector, gone, text, url, networkIdleMs }, timeout);
                    return { success: true, data: { ...result, selector, waited: true } };
                }
                case 'route': {
                    const { op = 'list', route, ref } = req.payload || {};
                    if (op === 'add')
                        return { success: true, data: { added: await this.engine.addRoute(route), routes: this.engine.listRoutes() } };
                    if (op === 'remove')
                        return { success: true, data: { removed: await this.engine.removeRoutes(ref), routes: this.engine.listRoutes() } };
                    if (op === 'list')
                        return { success: true, data: { routes: this.engine.listRoutes() } };
                    return { success: false, error: `Unknown route op '${op}': use add, remove or list` };
                }
                case 'upload': {
                    const { selector, files } = req.payload || {};
                    return { success: true, data: await this.engine.upload(selector, Array.isArray(files) ? files : []) };
                }
                case 'pdf': {
                    const { path: target, landscape, printBackground, format } = req.payload || {};
                    return { success: true, data: await this.engine.savePdf(target, { landscape, printBackground, format }) };
                }
                case 'viewport': {
                    // payload.viewport: a Viewport to set, null to reset, absent to only read it.
                    const payload = req.payload || {};
                    let mobileEmulated;
                    if ('viewport' in payload)
                        ({ mobileEmulated } = await this.engine.setViewport(payload.viewport ?? undefined));
                    const page = await this.engine.measureViewport();
                    return { success: true, data: { setting: this.engine.viewportSetting ?? null, page, ...(mobileEmulated === undefined ? {} : { mobileEmulated }) } };
                }
                case 'dialog': {
                    const { op = 'list', text, mode } = req.payload || {};
                    if (op === 'accept' || op === 'dismiss') {
                        const answered = await this.engine.answerDialog(op === 'accept', op === 'accept' ? text : undefined);
                        return { success: true, data: { answered, accepted: op === 'accept', pending: this.engine.pendingDialogs() } };
                    }
                    if (op === 'mode') {
                        this.engine.setDialogMode(mode, text);
                        return { success: true, data: { ...this.engine.dialogSettings, pending: this.engine.pendingDialogs() } };
                    }
                    if (op === 'list')
                        return { success: true, data: { ...this.engine.dialogSettings, pending: this.engine.pendingDialogs() } };
                    return { success: false, error: `Unknown dialog op '${op}': use accept, dismiss, mode or list` };
                }
                case 'stop': {
                    await this.engine.close();
                    return { success: true, data: { stopped: true } };
                }
                default:
                    return { success: false, error: `Unknown action: ${req.action}` };
            }
        }
        catch (err) {
            return { success: false, error: err.message || String(err) };
        }
    }
    /** Close the browser and remove the socket, without exiting. */
    async cleanup() {
        this.stopping = true;
        this.releaseSocket();
        await this.engine.close();
    }
    async shutdown() {
        await this.cleanup();
        process.exit(0);
    }
}
