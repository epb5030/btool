export declare const SOCKET_PATH: string;
export interface DaemonRequest {
    action: 'start' | 'stop' | 'navigate' | 'evaluate' | 'click' | 'fill' | 'snapshot' | 'screenshot' | 'elements' | 'cookies-get' | 'cookies-save' | 'cookies-load' | 'logs' | 'network' | 'exec' | 'status' | 'wait-for';
    payload?: any;
}
export interface DaemonResponse {
    success: boolean;
    data?: any;
    error?: string;
}
export declare class DaemonServer {
    private engine;
    private server;
    private stopping;
    /** Stop listening and remove the socket file; already-open connections can still be answered. */
    private releaseSocket;
    start(): Promise<void>;
    private handleRequest;
    /** Close the browser and remove the socket, without exiting. */
    cleanup(): Promise<void>;
    shutdown(): Promise<void>;
}
