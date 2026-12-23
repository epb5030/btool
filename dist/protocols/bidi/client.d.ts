export interface BiDiMessage {
    id?: number;
    type?: string;
    method?: string;
    params?: any;
    result?: any;
    error?: string;
    message?: string;
}
export declare const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
export declare class BiDiClient {
    private url;
    private defaultTimeoutMs;
    private ws;
    private messageId;
    private pendingRequests;
    private eventHandlers;
    /** Called when the connection closes on its own (not through close()). */
    onClose?: () => void;
    constructor(url: string, defaultTimeoutMs?: number);
    connect(timeoutMs?: number): Promise<void>;
    send(method: string, params?: Record<string, any>, options?: {
        timeoutMs?: number;
    }): Promise<any>;
    on(event: string, callback: (params: any) => void): void;
    private rejectAll;
    close(): void;
}
