/**
 * Console and network capture, fed with raw WebDriver BiDi or CDP events.
 * Kept apart from BrowserEngine so it can be tested without a browser.
 */
export interface LogEntry {
    level: string;
    text: string;
    timestamp: number;
    /** console: console.* calls; exception: uncaught errors; browser: the browser's own messages (CSP, network, ...). */
    type: 'console' | 'exception' | 'browser' | 'dialog';
    url?: string;
}
export interface NetworkEvent {
    method: string;
    url: string;
    state: 'pending' | 'complete' | 'failed';
    status?: number;
    statusText?: string;
    /** e.g. "net::ERR_NAME_NOT_RESOLVED" or "NS_ERROR_UNKNOWN_HOST" */
    error?: string;
    resourceType?: string;
    /** Wall-clock start, ms since the epoch. */
    timestamp: number;
    durationMs?: number;
    /** Handled by a route (#45): "blocked" or "mocked", with the route id. */
    route?: string;
}
export declare const MAX_ENTRIES = 500;
export declare class Capture {
    private readonly now;
    logs: LogEntry[];
    network: NetworkEvent[];
    /** In-flight requests by protocol request key. */
    private open;
    /** BiDi browsing context of each in-flight request, when known. */
    private openContext;
    /** CDP monotonic timestamps (seconds) of request starts, for durations. */
    private cdpStart;
    constructor(now?: () => number);
    reset(): void;
    static isError(l: LogEntry): boolean;
    static isFailed(e: NetworkEvent): boolean;
    /** With `errorsOnly`, only errors; `clear` removes only the entries returned. */
    getLogs(clear?: boolean, errorsOnly?: boolean): LogEntry[];
    /**
     * With `failedOnly`, only failed requests and 4xx/5xx. `clear` removes only the entries
     * returned, and never requests still in flight (so their completion lands).
     */
    getNetwork(clear?: boolean, failedOnly?: boolean): NetworkEvent[];
    private isOpen;
    /**
     * Stop waiting for the requests in flight (their tab is no longer listened to). They are
     * marked failed, as their outcome will never be known, and no longer count against network idle.
     */
    abandonInFlight(): void;
    /**
     * Requests started and not yet finished or failed; with `inContext`, only those whose
     * browsing context it accepts (it gets undefined when the context isn't known).
     */
    inFlight(inContext?: (context: string | undefined) => boolean): number;
    /** An alert/confirm/prompt/beforeunload the page opened, and what was done with it. */
    onDialog(kind: string, message: string, outcome: string, url?: string): void;
    private addLog;
    /** Routes that handled a request before its start event arrived, by key. */
    private routedEarly;
    /**
     * Note that a route handled this request: CDP key = the Network requestId (Fetch's
     * networkId); BiDi key = `${request}:${redirectCount}`, as onBiDi builds it.
     */
    markRouted(key: string, route: string): void;
    private startRequest;
    private finish;
    static readonly BIDI_EVENTS: string[];
    onBiDi(method: string, p: any): void;
    static readonly CDP_EVENTS: string[];
    /** CDP monotonic seconds -> wall-clock ms, anchored at the request's wallTime. */
    private cdpEnd;
    onCDP(method: string, p: any): void;
}
