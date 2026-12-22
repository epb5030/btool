import { DaemonClient, probeDaemon } from '../daemon/client.js';
import { DaemonServer } from '../daemon/server.js';
import type { DaemonRequest, DaemonResponse } from '../daemon/server.js';
import { socketPath } from '../daemon/paths.js';

/** Where MCP tool calls go: the shared daemon, or a browser engine inside the MCP process. */
export interface Backend {
  readonly mode: 'daemon' | 'standalone';
  send(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse>;
  /** True if a session exists to ask about, without starting anything. */
  isUp(): Promise<boolean>;
  /** Release what this MCP server owns. */
  close(): Promise<void>;
}

const stderrLog = (msg: string) => process.stderr.write(`btool: ${msg}\n`);

/**
 * Talks to the btool daemon, so MCP and the CLI drive the same browser. The daemon is spawned
 * on the first call that needs it. On exit, the MCP server stops the daemon only if it spawned
 * it; a daemon someone started with `btool start` is left running.
 */
export class DaemonBackend implements Backend {
  readonly mode = 'daemon' as const;
  private ready: Promise<void> | null = null;
  /** The pid of the daemon this process spawned, if any: only that one is stopped on exit. */
  private ownedPid: number | null = null;

  constructor(private readonly log: (msg: string) => void = stderrLog) {}

  private ensure(): Promise<void> {
    if (!this.ready) {
      // One promise for concurrent first calls, so only one daemon is spawned.
      this.ready = DaemonClient.ensureRunning({ log: this.log }).then(
        async ({ spawned }) => {
          if (spawned) {
            this.ownedPid = await this.daemonPid();
            this.log(`started the btool daemon (socket ${socketPath()}); it stops when this MCP server exits`);
          }
        },
        (err) => {
          this.ready = null;
          throw err;
        }
      );
    }
    return this.ready;
  }

  async send(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse> {
    // The daemon may have been stopped since the last call (`btool stop`): spawn a fresh one
    // now rather than failing this call with "Daemon is not running".
    if (this.ready && !DaemonClient.isRunning()) this.ready = null;
    await this.ensure();
    try {
      return await this.sendOnce(request, timeoutMs);
    } catch (err: any) {
      // A crashed daemon left its socket behind: the request never reached a daemon, so it is
      // safe to spawn a fresh one and send it once more rather than fail this call.
      if (err?.code !== 'BTOOL_STALE_SOCKET' || request.action === 'stop') throw err;
      this.ready = null;
      await this.ensure();
      return await this.sendOnce(request, timeoutMs);
    }
  }

  private async sendOnce(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse> {
    try {
      const res = await DaemonClient.send(request, timeoutMs);
      // `stop` ends the daemon; the next call spawns a fresh one.
      if (request.action === 'stop' && res.success) this.ready = null;
      return res;
    } catch (err) {
      // The daemon is gone (crashed, or stopped from the CLI): spawn a new one next time.
      if ((await probeDaemon()) !== 'running') this.ready = null;
      throw err;
    }
  }

  async isUp(): Promise<boolean> {
    return (await probeDaemon()) === 'running';
  }

  /** The pid of the daemon on the socket now, or null. */
  private async daemonPid(): Promise<number | null> {
    try {
      const res = await DaemonClient.send({ action: 'status' }, 5000);
      return res.success && typeof res.data?.pid === 'number' ? res.data.pid : null;
    } catch {
      return null;
    }
  }

  async close(): Promise<void> {
    const owned = this.ownedPid;
    this.ownedPid = null;
    if (owned === null || (await probeDaemon()) !== 'running') return;
    // The daemon we started may have been stopped and replaced by one the user started from the
    // CLI (`btool stop`, then `btool start`): leave that one alone.
    const current = await this.daemonPid();
    if (current !== owned) return;
    try {
      await DaemonClient.send({ action: 'stop' }, 20000);
    } catch (err: any) {
      this.log(`could not stop the daemon: ${err?.message || err}`);
    }
  }
}

/**
 * The browser runs inside the MCP process, as before the daemon was shared.
 * Chosen with `btool --mcp --standalone` or BTOOL_MCP_STANDALONE=1.
 */
export class InProcessBackend implements Backend {
  readonly mode = 'standalone' as const;
  // Never listens on a socket: requests are handled directly.
  private readonly server = new DaemonServer();

  async send(request: DaemonRequest): Promise<DaemonResponse> {
    return this.server.handle(request);
  }

  async isUp(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    await this.server.cleanup();
  }
}
