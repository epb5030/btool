import type { DaemonRequest, DaemonResponse } from '../daemon/server.js';
/** Where MCP tool calls go: the shared daemon, or a browser engine inside the MCP process. */
export interface Backend {
    readonly mode: 'daemon' | 'standalone';
    send(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse>;
    /** True if a session exists to ask about, without starting anything. */
    isUp(): Promise<boolean>;
    /** Release what this MCP server owns. */
    close(): Promise<void>;
}
/**
 * Talks to the btool daemon, so MCP and the CLI drive the same browser. The daemon is spawned
 * on the first call that needs it. On exit, the MCP server stops the daemon only if it spawned
 * it; a daemon someone started with `btool start` is left running.
 */
export declare class DaemonBackend implements Backend {
    private readonly log;
    readonly mode: "daemon";
    private ready;
    /** The pid of the daemon this process spawned, if any: only that one is stopped on exit. */
    private ownedPid;
    constructor(log?: (msg: string) => void);
    private ensure;
    send(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse>;
    private sendOnce;
    isUp(): Promise<boolean>;
    /** The pid of the daemon on the socket now, or null. */
    private daemonPid;
    close(): Promise<void>;
}
/**
 * The browser runs inside the MCP process, as before the daemon was shared.
 * Chosen with `btool --mcp --standalone` or BTOOL_MCP_STANDALONE=1.
 */
export declare class InProcessBackend implements Backend {
    readonly mode: "standalone";
    private readonly server;
    send(request: DaemonRequest): Promise<DaemonResponse>;
    isUp(): Promise<boolean>;
    close(): Promise<void>;
}
