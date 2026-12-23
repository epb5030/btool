import { PendingDialog } from '../engine/browser.js';
import { socketPath } from './paths.js';
export { socketPath };
export interface DaemonRequest {
    action: 'start' | 'stop' | 'navigate' | 'evaluate' | 'click' | 'fill' | 'type' | 'press' | 'hover' | 'select' | 'scroll' | 'tabs' | 'tab' | 'snapshot' | 'screenshot' | 'elements' | 'cookies-get' | 'cookies-save' | 'cookies-load' | 'logs' | 'network' | 'exec' | 'status' | 'wait-for' | 'dialog' | 'viewport' | 'pdf' | 'upload' | 'route';
    payload?: any;
}
export declare function describeDialog(d: PendingDialog): string;
export interface DaemonResponse {
    success: boolean;
    data?: any;
    error?: string;
    /** The command opened a dialog that is left open (dialog mode manual) before it finished. */
    dialog?: PendingDialog;
}
export interface DaemonServerOptions {
    /** Socket to listen on. Default: socketPath() (BTOOL_SOCKET or ~/.btool.sock). */
    socket?: string;
    /** One line per event. The spawned daemon's stderr goes to its log file. */
    log?: (msg: string) => void;
}
/**
 * An error message as the daemon log records it: its first line, with quoted text (which can be
 * a value typed into a field, page text or a script) replaced by "…", URLs cut to their origin,
 * and capped in length.
 */
export declare function redactError(error: unknown): string;
export declare class DaemonServer {
    private engine;
    private server;
    private stopping;
    private readonly socket;
    private readonly log;
    constructor(options?: DaemonServerOptions);
    /** Stop listening and remove the socket file; already-open connections can still be answered. */
    private releaseSocket;
    start(): Promise<void>;
    /** Run one request against the browser engine. Errors come back as `{ success: false }`. */
    handle(req: DaemonRequest): Promise<DaemonResponse>;
    private dispatch;
    /** Close the browser and remove the socket, without exiting. */
    cleanup(): Promise<void>;
    shutdown(): Promise<void>;
}
