import * as net from 'node:net';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { logPath, socketPath } from './paths.js';
import { sweepStaleDirs } from '../engine/sweep.js';
export const DEFAULT_DAEMON_TIMEOUT_MS = 120000;
/** Rotate the daemon log to daemon.log.1 once it passes this size. */
export const MAX_LOG_BYTES = 1024 * 1024;
/** The bin script, found from this module so it works whatever process.argv[1] is. */
const BIN_PATH = fileURLToPath(new URL('../../bin/btool.js', import.meta.url));
/** Connect to the socket and ask for `status`, to tell a live daemon from a leftover socket file. */
export function probeDaemon(socket = socketPath(), timeoutMs = 2000) {
    if (!fs.existsSync(socket))
        return Promise.resolve('absent');
    return new Promise((resolve) => {
        const conn = net.createConnection(socket);
        let buffer = '';
        let settled = false;
        const finish = (state) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            conn.destroy();
            resolve(state);
        };
        const timer = setTimeout(() => finish('unresponsive'), timeoutMs);
        conn.on('connect', () => conn.write(JSON.stringify({ action: 'status' }) + '\n'));
        conn.on('data', (chunk) => {
            buffer += chunk.toString();
            if (buffer.includes('\n'))
                finish('running');
        });
        conn.on('error', (err) => {
            if (err.code === 'ENOENT')
                finish('absent');
            else if (err.code === 'ECONNREFUSED' || err.code === 'ENOTSOCK')
                finish('stale');
            else
                finish('unresponsive');
        });
        // Accepted, then closed without a reply: a daemon shutting down. Treat its socket as gone.
        conn.on('close', () => finish(fs.existsSync(socket) ? 'stale' : 'absent'));
    });
}
/**
 * Rotate the daemon log to `<file>.1` once it passes MAX_LOG_BYTES. Copy, then truncate in place:
 * a running daemon's stderr is an O_APPEND descriptor on this file, so its next write lands at the
 * start of the emptied file instead of in a renamed one.
 */
export function rotateLogIfLarge(file, maxBytes = MAX_LOG_BYTES) {
    try {
        if (fs.statSync(file).size <= maxBytes)
            return false;
        fs.copyFileSync(file, `${file}.1`);
        fs.chmodSync(`${file}.1`, 0o600);
        fs.truncateSync(file, 0);
        return true;
    }
    catch {
        return false; // no log yet, or it went away
    }
}
/** Open the daemon log for appending (0600, in a 0700 directory), rotating it when large. */
function openLog(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    rotateLogIfLarge(file);
    const fd = fs.openSync(file, 'a', 0o600);
    fs.fchmodSync(fd, 0o600);
    return fd;
}
function logTail(file, lines = 15) {
    try {
        return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
    }
    catch {
        return '';
    }
}
export class DaemonClient {
    /** Whether the socket file exists. Cheap, but a crashed daemon leaves one too: see probeDaemon(). */
    static isRunning() {
        return fs.existsSync(socketPath());
    }
    static probe(timeoutMs) {
        return probeDaemon(socketPath(), timeoutMs);
    }
    /**
     * Make sure a daemon is answering, spawning one if needed. A stale socket left by a crashed
     * daemon is removed first, so `start` recovers in one call. The daemon's stdout and stderr
     * go to logPath(). Returns whether this call spawned the daemon.
     */
    static async ensureRunning(options = {}) {
        const log = options.log ?? (() => { });
        const socket = socketPath();
        const state = await probeDaemon(socket);
        if (state === 'running')
            return { spawned: false };
        if (state === 'unresponsive') {
            throw new Error(`A btool daemon holds ${socket} but did not answer. Check ${logPath()}, or stop that process and remove the socket.`);
        }
        if (state === 'stale') {
            try {
                fs.unlinkSync(socket);
                log(`Removed a stale daemon socket (${socket}) left by a daemon that exited.`);
            }
            catch {
                // already gone
            }
        }
        // A live daemon may still be using an old profile, so only sweep when none is running.
        if (options.sweep !== false)
            await sweepStaleDirs({ log });
        const logFile = logPath();
        const fd = openLog(logFile);
        let exit = null;
        try {
            const child = spawn(process.execPath, [BIN_PATH, '__daemon__'], {
                detached: true,
                stdio: ['ignore', fd, fd],
                env: { ...process.env, BTOOL_SOCKET: socket }
            });
            child.once('exit', (code, signal) => { exit = { code, signal }; });
            child.once('error', (err) => { exit = { code: null, signal: null }; fs.appendFileSync(logFile, `spawn failed: ${err.message}\n`); });
            child.unref();
        }
        finally {
            fs.closeSync(fd);
        }
        const deadline = Date.now() + (options.startTimeoutMs ?? 10000);
        while (Date.now() < deadline) {
            if (exit) {
                // Another process may have spawned a daemon at the same moment; ours then refuses
                // to take over its socket and exits. Use that one.
                if ((await probeDaemon(socket, 1000)) === 'running')
                    return { spawned: false };
                const e = exit;
                const tail = logTail(logFile);
                throw new Error(`The btool daemon exited during startup (${e.signal ? `signal ${e.signal}` : `exit code ${e.code}`}). ` +
                    `Log: ${logFile}${tail ? `\n${tail}` : ''}`);
            }
            if (fs.existsSync(socket) && (await probeDaemon(socket, 1000)) === 'running')
                return { spawned: true };
            await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`The btool daemon did not start listening on ${socket}. Log: ${logFile}`);
    }
    /**
     * Send one request to the daemon. `timeoutMs` bounds the whole round trip
     * (0 disables it, e.g. for `exec`, which may legitimately run for a long time).
     */
    static async send(request, timeoutMs = DEFAULT_DAEMON_TIMEOUT_MS) {
        const socket = socketPath();
        if (!fs.existsSync(socket)) {
            throw new Error(`Daemon is not running. Start it first with: btool start --browser [zen|firefox|brave]`);
        }
        return new Promise((resolve, reject) => {
            const conn = net.createConnection(socket);
            let buffer = "";
            let answered = false;
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    answered = true;
                    conn.destroy();
                    reject(new Error(`Timed out after ${timeoutMs}ms waiting for the daemon to answer '${request.action}'`));
                }, timeoutMs)
                : null;
            const done = () => { if (timer)
                clearTimeout(timer); };
            conn.on("connect", () => {
                conn.write(JSON.stringify(request) + "\n");
            });
            conn.on("data", (chunk) => {
                buffer += chunk.toString();
                if (buffer.includes("\n")) {
                    const line = buffer.split("\n")[0];
                    answered = true;
                    done();
                    conn.end();
                    try {
                        resolve(JSON.parse(line));
                    }
                    catch (e) {
                        reject(e);
                    }
                }
            });
            conn.on("close", () => {
                // A daemon that exits (or is shutting down) without answering must not leave us waiting.
                if (answered)
                    return;
                done();
                reject(new Error(`The daemon closed the connection without answering '${request.action}'. Run the command again.`));
            });
            conn.on("error", (err) => {
                if (answered)
                    return;
                answered = true;
                done();
                conn.destroy();
                if (err.code === "ECONNREFUSED") {
                    // The daemon died and left its socket behind.
                    try {
                        fs.unlinkSync(socket);
                    }
                    catch { }
                    reject(Object.assign(new Error(`The btool daemon is not running (it left a stale socket, now removed; see ${logPath()}). Start it with: btool start`), { code: 'BTOOL_STALE_SOCKET' }));
                }
                else if (err.code === "ECONNRESET") {
                    reject(new Error(`The daemon dropped the connection while handling '${request.action}'. See ${logPath()}`));
                }
                else {
                    reject(err);
                }
            });
        });
    }
}
