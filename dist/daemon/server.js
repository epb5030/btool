import * as net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { BrowserEngine } from '../engine/browser.js';
import { ShellRunner } from '../engine/shell.js';
export const SOCKET_PATH = path.join(os.homedir(), '.btool.sock');
export class DaemonServer {
    engine = new BrowserEngine();
    server = null;
    stopping = false;
    /** Stop listening and remove the socket file; already-open connections can still be answered. */
    releaseSocket() {
        if (this.server) {
            this.server.close();
            this.server = null;
        }
        try {
            fs.unlinkSync(SOCKET_PATH);
        }
        catch {
            // already gone
        }
    }
    async start() {
        if (fs.existsSync(SOCKET_PATH)) {
            try {
                fs.unlinkSync(SOCKET_PATH);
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
                        const res = await this.handleRequest(req);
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
        return new Promise((resolve) => {
            this.server.listen(SOCKET_PATH, () => {
                resolve();
            });
        });
    }
    async handleRequest(req) {
        try {
            switch (req.action) {
                case 'start': {
                    const { browser = 'zen', headless = true, profile, port = 9222, restart = false } = req.payload || {};
                    const restarted = restart && this.engine.isActive;
                    await this.engine.launch({ browser, headless, profile, port, restart });
                    return { success: true, data: { browser, restarted, message: `${restarted ? 'Restarted' : 'Launched'} ${browser}` } };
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
                    await this.engine.click(req.payload.selector, waitForMs);
                    return { success: true, data: { clicked: req.payload.selector, waitForMs } };
                }
                case 'fill': {
                    const result = await this.engine.fill(req.payload.selector, req.payload.value);
                    return { success: true, data: { filled: req.payload.selector, ...result } };
                }
                case 'snapshot': {
                    const data = await this.engine.getSnapshot();
                    return { success: true, data };
                }
                case 'screenshot': {
                    const res = await this.engine.captureScreenshot(req.payload?.path);
                    return { success: true, data: res };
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
                    const savedPath = await this.engine.saveCookies(req.payload.path);
                    return { success: true, data: { path: savedPath } };
                }
                case 'cookies-load': {
                    const count = await this.engine.loadCookies(req.payload.path);
                    return { success: true, data: { loaded: count } };
                }
                case 'logs': {
                    const logs = this.engine.getLogs(Boolean(req.payload?.clear));
                    return { success: true, data: logs };
                }
                case 'network': {
                    const events = this.engine.getNetwork(Boolean(req.payload?.clear));
                    return { success: true, data: events };
                }
                case 'exec': {
                    const { command, cwd, timeoutMs } = req.payload || {};
                    const res = await ShellRunner.run(command, { cwd, timeoutMs });
                    return { success: true, data: res };
                }
                case 'status': {
                    return { success: true, data: { activeBrowser: this.engine.activeBrowser } };
                }
                case 'wait-for': {
                    const { selector, timeout = 30000 } = req.payload || {};
                    if (!selector) {
                        return { success: false, error: 'wait-for requires selector in payload' };
                    }
                    await this.engine.waitForSelector(selector, timeout);
                    return { success: true, data: { selector, waited: true } };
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
