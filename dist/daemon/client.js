import * as net from 'node:net';
import * as fs from 'node:fs';
import { SOCKET_PATH } from './server.js';
export const DEFAULT_DAEMON_TIMEOUT_MS = 120000;
export class DaemonClient {
    static isRunning() {
        return fs.existsSync(SOCKET_PATH);
    }
    /**
     * Send one request to the daemon. `timeoutMs` bounds the whole round trip
     * (0 disables it, e.g. for `exec`, which may legitimately run for a long time).
     */
    static async send(request, timeoutMs = DEFAULT_DAEMON_TIMEOUT_MS) {
        if (!this.isRunning()) {
            throw new Error(`Daemon is not running. Start it first with: btool start --browser [zen|firefox|brave]`);
        }
        return new Promise((resolve, reject) => {
            const socket = net.createConnection(SOCKET_PATH);
            let buffer = "";
            let answered = false;
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    socket.destroy();
                    reject(new Error(`Timed out after ${timeoutMs}ms waiting for the daemon to answer '${request.action}'`));
                }, timeoutMs)
                : null;
            const done = () => { if (timer)
                clearTimeout(timer); };
            socket.on("connect", () => {
                socket.write(JSON.stringify(request) + "\n");
            });
            socket.on("data", (chunk) => {
                buffer += chunk.toString();
                if (buffer.includes("\n")) {
                    const line = buffer.split("\n")[0];
                    try {
                        const res = JSON.parse(line);
                        answered = true;
                        done();
                        socket.end();
                        resolve(res);
                    }
                    catch (e) {
                        answered = true;
                        done();
                        socket.end();
                        reject(e);
                    }
                }
            });
            socket.on("close", () => {
                // A daemon that exits (or is shutting down) without answering must not leave us waiting.
                if (answered)
                    return;
                done();
                reject(new Error(`The daemon closed the connection without answering '${request.action}'. Run the command again.`));
            });
            socket.on("error", (err) => {
                answered = true;
                done();
                socket.end();
                const errAny = err;
                if (errAny.code === "ECONNREFUSED" || errAny.code === "ECONNRESET") {
                    // Daemon died, clean up stale socket
                    try {
                        fs.unlinkSync(SOCKET_PATH);
                    }
                    catch { }
                    reject(new Error("Daemon died unexpectedly - removed stale socket, run btool start again"));
                }
                else {
                    reject(err);
                }
            });
        });
    }
}
