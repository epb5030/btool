export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
export class BiDiClient {
    url;
    defaultTimeoutMs;
    ws = null;
    messageId = 1;
    pendingRequests = new Map();
    eventHandlers = new Map();
    /** Called when the connection closes on its own (not through close()). */
    onClose;
    constructor(url, defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
        this.url = url;
        this.defaultTimeoutMs = defaultTimeoutMs;
    }
    async connect(timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                settled = true;
                reject(new Error(`Timeout connecting to WebDriver BiDi at ${this.url}`));
            }, timeoutMs);
            try {
                this.ws = new WebSocket(this.url);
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
                        reject(new Error(`Failed to connect to WebDriver BiDi at ${this.url}`));
                    }
                };
                this.ws.onmessage = (event) => {
                    let data;
                    try {
                        data = JSON.parse(event.data.toString());
                    }
                    catch (e) {
                        console.error('Failed to parse BiDi message:', e);
                        return;
                    }
                    if (data.id !== undefined) {
                        const pending = this.pendingRequests.get(data.id);
                        if (!pending)
                            return;
                        this.pendingRequests.delete(data.id);
                        if (pending.timer)
                            clearTimeout(pending.timer);
                        if (data.type === 'error' || data.error) {
                            pending.reject(new Error(`BiDi Error (${data.error}) in ${pending.method}: ${data.message || ''}`));
                        }
                        else {
                            pending.resolve(data.result);
                        }
                    }
                    else if (data.method) {
                        const listeners = this.eventHandlers.get(data.method);
                        if (listeners) {
                            for (const fn of [...listeners]) {
                                try {
                                    fn(data.params);
                                }
                                catch (e) {
                                    console.error(`BiDi event handler for ${data.method} failed:`, e);
                                }
                            }
                        }
                    }
                };
                const ws = this.ws;
                ws.onclose = () => {
                    // close() clears this.ws first, so a match means the other end went away.
                    const unexpected = this.ws === ws;
                    this.rejectAll(new Error('BiDi WebSocket closed'));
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
    async send(method, params = {}, options = {}) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error('BiDi WebSocket is not open');
        }
        const id = this.messageId++;
        const payload = { id, method, params };
        const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
        return new Promise((resolve, reject) => {
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pendingRequests.delete(id);
                    reject(new Error(`BiDi request ${method} timed out after ${timeoutMs}ms`));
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
        this.rejectAll(new Error('BiDi client closed'));
    }
}
