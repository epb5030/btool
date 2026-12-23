export interface CDPMessage {
    id?: number;
    method?: string;
    params?: any;
    result?: any;
    sessionId?: string;
    error?: {
        code: number;
        message: string;
        data?: any;
    };
}
export declare const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
/**
 * Chrome DevTools Protocol client.
 *
 * Connects to the browser-level endpoint (from /json/version) and drives one page
 * through a flattened target session: `attachToPage` sets `sessionId`, after which
 * every `send` is routed to that page. Browser-level commands (Target.*) are sent
 * with `{ browserLevel: true }`.
 */
export declare class CDPClient {
    private wsUrl;
    private defaultTimeoutMs;
    private ws;
    private messageId;
    private pendingRequests;
    private eventHandlers;
    /** Called when the connection closes on its own (not through close()). */
    onClose?: () => void;
    /** Handlers that get an event from every session, with its sessionId (see onAnySession). */
    private anySessionHandlers;
    sessionId: string | null;
    constructor(wsUrl: string, defaultTimeoutMs?: number);
    static discoverWebSocketUrl(port: number): Promise<string>;
    connect(timeoutMs?: number): Promise<void>;
    /** The page target the client is attached to (see attachToPage / useSession). */
    targetId: string | null;
    /**
     * Attach to an existing page target (creating one if none exists) using a
     * flattened session, so Page/Runtime/DOM/Network commands work.
     */
    attachToPage(): Promise<string>;
    /** Open a flattened session to a target without switching to it. */
    attachToTarget(targetId: string): Promise<string>;
    /** Route commands, and page events, to this session from now on (switching tabs). */
    useSession(targetId: string, sessionId: string): void;
    send(method: string, params?: Record<string, any>, options?: {
        timeoutMs?: number;
        browserLevel?: boolean;
        sessionId?: string;
    }): Promise<any>;
    on(event: string, callback: (params: any) => void): void;
    /**
     * Like on(), but for events from every attached session, not only the current one, with the
     * session they came from (e.g. a dialog in a background tab, which must still be answered).
     */
    onAnySession(event: string, callback: (params: any, sessionId?: string) => void): void;
    off(event: string, callback: (params: any) => void): void;
    /** Resolve with the params of the next matching event, or reject after timeoutMs. */
    waitForEvent(event: string, predicate?: (params: any) => boolean, timeoutMs?: number): {
        promise: Promise<any>;
        cancel: () => void;
    };
    private rejectAll;
    close(): void;
}
