import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { constants as osConstants } from 'node:os';

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** Always a number: the command's exit code, 124 on timeout, or 128 + signal number. */
  exitCode: number;
  timedOut?: boolean;
  signal?: string;
  truncated?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  /** Kill the command (and anything it started) after this many ms. 0 or undefined = no limit. */
  timeoutMs?: number;
  /** Per-stream output cap; extra output is dropped and `truncated` is set. */
  maxBuffer?: number;
}

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
/**
 * After the shell exits, how long to keep reading output still in the pipes. A background
 * process the command started (`server &`) inherits the pipes and holds them open, so waiting
 * for them to close would wait for that process too.
 */
export const OUTPUT_GRACE_MS = 200;
const TIMEOUT_EXIT_CODE = 124; // same as coreutils `timeout`

export class ShellRunner {
  static async run(command: string, cwdOrOptions: string | ExecOptions = {}): Promise<ExecResult> {
    const options: ExecOptions = typeof cwdOrOptions === 'string' ? { cwd: cwdOrOptions } : cwdOrOptions;
    const cwd = options.cwd || process.cwd();
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;

    let isDir = false;
    try {
      isDir = statSync(cwd).isDirectory();
    } catch {
      // fall through
    }
    if (!isDir) throw new Error(`Working directory does not exist: ${cwd}`);

    return new Promise((resolve, reject) => {
      // Own process group, so a timeout can kill pipelines and background children too.
      const child = spawn('/bin/sh', ['-c', command], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });

      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const size = { out: 0, err: 0 };
      let truncated = false;
      const collect = (chunks: Buffer[], key: 'out' | 'err') => (d: Buffer) => {
        const room = maxBuffer - size[key];
        if (room <= 0) {
          truncated = true;
          return;
        }
        const piece = d.length > room ? d.subarray(0, room) : d;
        if (piece.length < d.length) truncated = true;
        chunks.push(piece);
        size[key] += piece.length;
      };
      child.stdout.on('data', collect(out, 'out'));
      child.stderr.on('data', collect(err, 'err'));

      let timedOut = false;
      const killGroup = (sig: NodeJS.Signals) => {
        try {
          process.kill(-child.pid!, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // already gone
          }
        }
      };
      let killTimer: ReturnType<typeof setTimeout> | undefined;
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

      let finished = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearTimeout(graceTimer);
        // Stop collecting: anything a background process writes from now on is not this command's.
        // Keep draining (and discarding) rather than closing the pipes, or its next write would
        // kill it with SIGPIPE; unref so the open pipes don't keep this process alive.
        for (const stream of [child.stdout, child.stderr]) {
          stream.removeAllListeners('data');
          stream.on('error', () => {});
          stream.resume();
          (stream as unknown as { unref?: () => void }).unref?.();
        }
        let stderr = Buffer.concat(err).toString().trim();
        let exitCode: number;
        if (timedOut) {
          exitCode = TIMEOUT_EXIT_CODE;
          stderr = [stderr, `btool: command timed out after ${options.timeoutMs}ms and was killed`].filter(Boolean).join('\n');
        } else if (signal) {
          exitCode = 128 + ((osConstants.signals as Record<string, number>)[signal] ?? 0);
        } else {
          exitCode = code ?? 1;
        }
        const result: ExecResult = { stdout: Buffer.concat(out).toString().trim(), stderr, exitCode };
        if (timedOut) result.timedOut = true;
        if (signal && !timedOut) result.signal = signal;
        if (truncated) result.truncated = true;
        resolve(result);
      };

      // Normally the pipes close right after the shell exits ('close'). If a background process
      // keeps them open, finish OUTPUT_GRACE_MS after the exit instead of waiting for it.
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      child.once('exit', (code, signal) => {
        graceTimer = setTimeout(() => finish(code, signal), OUTPUT_GRACE_MS);
      });
      child.once('close', (code, signal) => finish(code, signal));
    });
  }
}
