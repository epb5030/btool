import type { DaemonRequest, DaemonResponse } from './server.js';
export declare const DEFAULT_DAEMON_TIMEOUT_MS = 120000;
/** Rotate the daemon log to daemon.log.1 once it passes this size. */
export declare const MAX_LOG_BYTES: number;
/**
 * - `running`: a daemon answered.
 * - `unresponsive`: something accepted the connection but did not answer in time.
 * - `stale`: the socket file exists but nothing listens on it (a daemon crashed).
 * - `absent`: no socket file.
 */
export type DaemonState = 'running' | 'unresponsive' | 'stale' | 'absent';
/** Connect to the socket and ask for `status`, to tell a live daemon from a leftover socket file. */
export declare function probeDaemon(socket?: string, timeoutMs?: number): Promise<DaemonState>;
/**
 * Rotate the daemon log to `<file>.1` once it passes MAX_LOG_BYTES. Copy, then truncate in place:
 * a running daemon's stderr is an O_APPEND descriptor on this file, so its next write lands at the
 * start of the emptied file instead of in a renamed one.
 */
export declare function rotateLogIfLarge(file: string, maxBytes?: number): boolean;
export interface EnsureOptions {
    /** Progress messages (stale socket removed, old temp dirs swept). */
    log?: (msg: string) => void;
    /** How long to wait for a freshly spawned daemon to answer. */
    startTimeoutMs?: number;
    /** Clean up stale btool-* temp dirs before spawning (default true). */
    sweep?: boolean;
}
export declare class DaemonClient {
    /** Whether the socket file exists. Cheap, but a crashed daemon leaves one too: see probeDaemon(). */
    static isRunning(): boolean;
    static probe(timeoutMs?: number): Promise<DaemonState>;
    /**
     * Make sure a daemon is answering, spawning one if needed. A stale socket left by a crashed
     * daemon is removed first, so `start` recovers in one call. The daemon's stdout and stderr
     * go to logPath(). Returns whether this call spawned the daemon.
     */
    static ensureRunning(options?: EnsureOptions): Promise<{
        spawned: boolean;
    }>;
    /**
     * Send one request to the daemon. `timeoutMs` bounds the whole round trip
     * (0 disables it, e.g. for `exec`, which may legitimately run for a long time).
     */
    static send(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse>;
}
