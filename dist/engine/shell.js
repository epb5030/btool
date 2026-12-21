import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const TIMEOUT_EXIT_CODE = 124; // same as coreutils `timeout`
export class ShellRunner {
    static async run(command, cwdOrOptions = {}) {
        const options = typeof cwdOrOptions === 'string' ? { cwd: cwdOrOptions } : cwdOrOptions;
        const cwd = options.cwd || process.cwd();
        const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
        let isDir = false;
        try {
            isDir = statSync(cwd).isDirectory();
        }
        catch {
            // fall through
        }
        if (!isDir)
            throw new Error(`Working directory does not exist: ${cwd}`);
        return new Promise((resolve, reject) => {
            // Own process group, so a timeout can kill pipelines and background children too.
            const child = spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
            const out = [];
            const err = [];
            const size = { out: 0, err: 0 };
            let truncated = false;
            const collect = (chunks, key) => (d) => {
                const room = maxBuffer - size[key];
                if (room <= 0) {
                    truncated = true;
                    return;
                }
                const piece = d.length > room ? d.subarray(0, room) : d;
                if (piece.length < d.length)
                    truncated = true;
                chunks.push(piece);
                size[key] += piece.length;
            };
            child.stdout.on('data', collect(out, 'out'));
            child.stderr.on('data', collect(err, 'err'));
            let timedOut = false;
            const killGroup = (sig) => {
                try {
                    process.kill(-child.pid, sig);
                }
                catch {
                    try {
                        child.kill(sig);
                    }
                    catch {
                        // already gone
                    }
                }
            };
            let killTimer;
            const timer = options.timeoutMs && options.timeoutMs > 0
                ? setTimeout(() => {
                    timedOut = true;
                    killGroup('SIGTERM');
                    killTimer = setTimeout(() => killGroup('SIGKILL'), 2000);
                }, options.timeoutMs)
                : undefined;
            child.once('error', (e) => {
                clearTimeout(timer);
                clearTimeout(killTimer);
                reject(e);
            });
            child.once('close', (code, signal) => {
                clearTimeout(timer);
                clearTimeout(killTimer);
                let stderr = Buffer.concat(err).toString().trim();
                let exitCode;
                if (timedOut) {
                    exitCode = TIMEOUT_EXIT_CODE;
                    stderr = [stderr, `btool: command timed out after ${options.timeoutMs}ms and was killed`].filter(Boolean).join('\n');
                }
                else if (signal) {
                    exitCode = 128 + (osConstants.signals[signal] ?? 0);
                }
                else {
                    exitCode = code ?? 1;
                }
                const result = { stdout: Buffer.concat(out).toString().trim(), stderr, exitCode };
                if (timedOut)
                    result.timedOut = true;
                if (signal && !timedOut)
                    result.signal = signal;
                if (truncated)
                    result.truncated = true;
                resolve(result);
            });
        });
    }
}
