import { DaemonRequest, DaemonResponse } from './server.js';
export declare const DEFAULT_DAEMON_TIMEOUT_MS = 120000;
export declare class DaemonClient {
    static isRunning(): boolean;
    /**
     * Send one request to the daemon. `timeoutMs` bounds the whole round trip
     * (0 disables it, e.g. for `exec`, which may legitimately run for a long time).
     */
    static send(request: DaemonRequest, timeoutMs?: number): Promise<DaemonResponse>;
}
