export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
/**
 * Chrome DevTools Protocol client.
 *
 * Connects to the browser-level endpoint (from /json/version) and drives one page
 * through a flattened target session: `attachToPage` sets `sessionId`, after which
 * every `send` is routed to that page. Browser-level commands (Target.*) are sent
 * with `{ browserLevel: true }`.
 */
export class CDPClient {
    wsUrl;
    defaultTimeoutMs;
    ws = null;
    messageId = 1;
    pendingRequests = new Map();
    eventHandlers = new Map();
    /** Called when the connection closes on its own (not through close()). */
    onClose;
    /** Handlers that get an event from every session, with its sessionId (see onAnySession). */
    anySessionHandlers = new Map();
    sessionId = null;
    constructor(wsUrl, defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
        this.wsUrl = wsUrl;
        this.defaultTimeoutMs = defaultTimeoutMs;
    }
    static async discoverWebSocketUrl(port) {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (!res.ok) {
            throw new Error(`Failed to query CDP discovery endpoint on port ${port}: ${res.statusText}`);
        }
        const data = await res.json();
        if (!data.webSocketDebuggerUrl) {
            throw new Error(`No webSocketDebuggerUrl found on port ${port}`);
        }
        return data.webSocketDebuggerUrl;
    }
    async connect(timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                settled = true;
                reject(new Error(`Timeout connecting to CDP at ${this.wsUrl}`));
            }, timeoutMs);
            try {
                this.ws = new WebSocket(this.wsUrl);
                this.ws.onopen = () => {
                    clearTimeout(timer);
                    if (!settled) {
                        settled = true;
                        resolve();
                    }
                };
                this.ws.onerror = () => {
                    clearTimeout(timer);
                    if (!settled) {
                        settled = true;
                        reject(new Error(`Failed to connect to CDP at ${this.wsUrl}`));
                    }
                };
                this.ws.onmessage = (event) => {
                    let data;
                    try {
                        data = JSON.parse(event.data.toString());
                    }
                    catch (e) {
                        console.error('Failed to parse CDP message:', e);
                        return;
                    }
                    if (data.id !== undefined) {
                        const pending = this.pendingRequests.get(data.id);
                        if (!pending)
                            return;
                        this.pendingRequests.delete(data.id);
                        if (pending.timer)
                            clearTimeout(pending.timer);
                        if (data.error) {
                            pending.reject(new Error(`CDP Error (${data.error.code}) in ${pending.method}: ${data.error.message}`));
                        }
                        else {
                            pending.resolve(data.result);
                        }
                    }
                    else if (data.method) {
                        for (const fn of this.anySessionHandlers.get(data.method) ?? []) {
                            try {
                                fn(data.params, data.sessionId);
                            }
                            catch (e) {
                                console.error(`CDP event handler for ${data.method} failed:`, e);
                            }
                        }
                        // Only deliver events for the attached page (or browser-level events).
                        if (data.sessionId && this.sessionId && data.sessionId !== this.sessionId)
                            return;
                        const listeners = this.eventHandlers.get(data.method);
                        if (listeners) {
                            for (const fn of [...listeners]) {
                                try {
                                    fn(data.params);
                                }
                                catch (e) {
                                    console.error(`CDP event handler for ${data.method} failed:`, e);
                                }
                            }
                        }
                    }
                };
                const ws = this.ws;
                ws.onclose = () => {
                    // close() clears this.ws first, so a match means the other end went away.
                    const unexpected = this.ws === ws;
                    this.rejectAll(new Error('CDP WebSocket closed'));
                    if (unexpected) {
                        this.ws = null;
                        this.onClose?.();
                    }
                };
            }
            catch (err) {
                clearTimeout(timer);
                settled = true;
                reject(err);
            }
        });
    }
    /** The page target the client is attached to (see attachToPage / useSession). */
    targetId = null;
    /**
     * Attach to an existing page target (creating one if none exists) using a
     * flattened session, so Page/Runtime/DOM/Network commands work.
     */
    async attachToPage() {
        const { targetInfos = [] } = await this.send('Target.getTargets', {}, { browserLevel: true });
        let target = targetInfos.find((t) => t.type === 'page');
        let targetId = target?.targetId;
        if (!targetId) {
            const created = await this.send('Target.createTarget', { url: 'about:blank' }, { browserLevel: true });
            targetId = created.targetId;
        }
        const sessionId = await this.attachToTarget(targetId);
        this.useSession(targetId, sessionId);
        return sessionId;
    }
    /** Open a flattened session to a target without switching to it. */
    async attachToTarget(targetId) {
        const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, { browserLevel: true });
        if (!sessionId)
            throw new Error(`Failed to attach to CDP page target ${targetId}`);
        return sessionId;
    }
    /** Route commands, and page events, to this session from now on (switching tabs). */
    useSession(targetId, sessionId) {
        this.targetId = targetId;
        this.sessionId = sessionId;
    }
    async send(method, params = {}, options = {}) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error('CDP WebSocket is not open');
        }
        const id = this.messageId++;
        const payload = { id, method, params };
        const sessionId = options.sessionId ?? this.sessionId;
        if (sessionId && !options.browserLevel)
            payload.sessionId = sessionId;
        const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
        return new Promise((resolve, reject) => {
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pendingRequests.delete(id);
                    reject(new Error(`CDP request ${method} timed out after ${timeoutMs}ms`));
                }, timeoutMs)
                : null;
            this.pendingRequests.set(id, { method, resolve, reject, timer });
            this.ws.send(JSON.stringify(payload));
        });
    }
    on(event, callback) {
        const handlers = this.eventHandlers.get(event) || [];
        handlers.push(callback);
        this.eventHandlers.set(event, handlers);
    }
    /**
     * Like on(), but for events from every attached session, not only the current one, with the
     * session they came from (e.g. a dialog in a background tab, which must still be answered).
     */
    onAnySession(event, callback) {
        const handlers = this.anySessionHandlers.get(event) || [];
        handlers.push(callback);
        this.anySessionHandlers.set(event, handlers);
    }
    off(event, callback) {
        const handlers = this.eventHandlers.get(event);
        if (!handlers)
            return;
        const idx = handlers.indexOf(callback);
        if (idx >= 0)
            handlers.splice(idx, 1);
    }
    /** Resolve with the params of the next matching event, or reject after timeoutMs. */
    waitForEvent(event, predicate = () => true, timeoutMs = this.defaultTimeoutMs) {
        let handler = () => { };
        let timer = null;
        const cancel = () => {
            this.off(event, handler);
            if (timer)
                clearTimeout(timer);
        };
        const promise = new Promise((resolve, reject) => {
            handler = (params) => {
                if (!predicate(params))
                    return;
                cancel();
                resolve(params);
            };
            this.on(event, handler);
            timer = setTimeout(() => {
                cancel();
                reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${event}`));
            }, timeoutMs);
        });
        return { promise, cancel };
    }
    rejectAll(err) {
        for (const [, req] of this.pendingRequests) {
            if (req.timer)
                clearTimeout(req.timer);
            req.reject(err);
        }
        this.pendingRequests.clear();
    }
    close() {
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        this.rejectAll(new Error('CDP client closed'));
    }
}
