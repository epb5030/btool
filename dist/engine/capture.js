/**
 * Console and network capture, fed with raw WebDriver BiDi or CDP events.
 * Kept apart from BrowserEngine so it can be tested without a browser.
 */
export const MAX_ENTRIES = 500;
/** Render a CDP Runtime.RemoteObject the way console.log would, roughly. */
function cdpArg(a) {
    if (!a)
        return '';
    if ('value' in a)
        return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
    if (a.unserializableValue !== undefined)
        return String(a.unserializableValue);
    if (a.type === 'undefined')
        return 'undefined';
    return a.description ?? a.className ?? a.type ?? '';
}
function cdpExceptionText(details) {
    const exc = details?.exception;
    const desc = exc?.description ?? (exc && 'value' in exc ? String(exc.value) : '');
    // description has the message plus stack; text is the "Uncaught" prefix
    const head = desc ? desc.split('\n')[0] : '';
    const prefix = details?.text && details.text !== head ? `${details.text} ` : '';
    return `${prefix}${head}`.trim() || details?.text || 'Uncaught exception';
}
export class Capture {
    now;
    logs = [];
    network = [];
    /** In-flight requests by protocol request key. */
    open = new Map();
    /** BiDi browsing context of each in-flight request, when known. */
    openContext = new Map();
    /** CDP monotonic timestamps (seconds) of request starts, for durations. */
    cdpStart = new Map();
    constructor(now = Date.now) {
        this.now = now;
    }
    reset() {
        this.logs = [];
        this.network = [];
        this.open.clear();
        this.openContext.clear();
        this.cdpStart.clear();
        this.routedEarly.clear();
    }
    static isError(l) {
        return l.level === 'error' || l.type === 'exception';
    }
    static isFailed(e) {
        return e.state === 'failed' || (e.status ?? 0) >= 400;
    }
    /** With `errorsOnly`, only errors; `clear` removes only the entries returned. */
    getLogs(clear = false, errorsOnly = false) {
        const picked = errorsOnly ? this.logs.filter(Capture.isError) : [...this.logs];
        if (clear)
            this.logs = errorsOnly ? this.logs.filter((l) => !Capture.isError(l)) : [];
        return picked;
    }
    /**
     * With `failedOnly`, only failed requests and 4xx/5xx. `clear` removes only the entries
     * returned, and never requests still in flight (so their completion lands).
     */
    getNetwork(clear = false, failedOnly = false) {
        const picked = failedOnly ? this.network.filter(Capture.isFailed) : this.network;
        const copy = picked.map((e) => ({ ...e }));
        if (clear) {
            const returned = new Set(picked);
            this.network = this.network.filter((e) => !returned.has(e) || e.state === 'pending' && this.isOpen(e));
        }
        return copy;
    }
    isOpen(ev) {
        for (const v of this.open.values())
            if (v === ev)
                return true;
        return false;
    }
    /**
     * Stop waiting for the requests in flight (their tab is no longer listened to). They are
     * marked failed, as their outcome will never be known, and no longer count against network idle.
     */
    abandonInFlight() {
        const now = this.now();
        for (const ev of this.open.values()) {
            ev.state = 'failed';
            ev.error = 'abandoned (switched tabs before it finished)';
            ev.durationMs = Math.max(0, Math.round(now - ev.timestamp));
        }
        this.open.clear();
        this.openContext.clear();
        this.cdpStart.clear();
    }
    /**
     * Requests started and not yet finished or failed; with `inContext`, only those whose
     * browsing context it accepts (it gets undefined when the context isn't known).
     */
    inFlight(inContext) {
        if (!inContext)
            return this.open.size;
        let n = 0;
        for (const key of this.open.keys())
            if (inContext(this.openContext.get(key)))
                n++;
        return n;
    }
    /** An alert/confirm/prompt/beforeunload the page opened, and what was done with it. */
    onDialog(kind, message, outcome, url) {
        const entry = { level: 'info', text: `${kind} ${JSON.stringify(message ?? '')} (${outcome})`, timestamp: Date.now(), type: 'dialog' };
        if (url)
            entry.url = url;
        this.addLog(entry);
    }
    addLog(entry) {
        this.logs.push(entry);
        if (this.logs.length > MAX_ENTRIES)
            this.logs.shift();
    }
    /** Routes that handled a request before its start event arrived, by key. */
    routedEarly = new Map();
    /**
     * Note that a route handled this request: CDP key = the Network requestId (Fetch's
     * networkId); BiDi key = `${request}:${redirectCount}`, as onBiDi builds it.
     */
    markRouted(key, route) {
        const ev = this.open.get(key);
        if (ev) {
            ev.route = route;
            return;
        }
        if (this.routedEarly.size > MAX_ENTRIES)
            this.routedEarly.clear();
        this.routedEarly.set(key, route);
    }
    startRequest(key, ev) {
        const routed = this.routedEarly.get(key);
        if (routed) {
            ev.route = routed;
            this.routedEarly.delete(key);
        }
        this.open.set(key, ev);
        this.network.push(ev);
        if (this.network.length > MAX_ENTRIES) {
            const dropped = this.network.shift();
            for (const [k, v] of this.open)
                if (v === dropped) {
                    this.open.delete(k);
                    this.openContext.delete(k);
                }
        }
    }
    finish(key, update, endMs) {
        const ev = this.open.get(key);
        if (!ev)
            return undefined;
        Object.assign(ev, update);
        ev.durationMs = Math.max(0, Math.round((endMs ?? this.now()) - ev.timestamp));
        if (ev.state !== 'pending') {
            this.open.delete(key);
            this.openContext.delete(key);
        }
        return ev;
    }
    // ---- WebDriver BiDi ----
    static BIDI_EVENTS = [
        'log.entryAdded',
        'network.beforeRequestSent',
        'network.responseCompleted',
        'network.fetchError'
    ];
    onBiDi(method, p) {
        // A redirect reuses the request id with a higher redirectCount; each hop is its own entry.
        const key = `${p?.request?.request}:${p?.redirectCount ?? 0}`;
        switch (method) {
            case 'log.entryAdded':
                this.addLog({
                    level: p.level || 'info',
                    text: p.text ?? (Array.isArray(p.args) ? p.args.map((a) => a?.value ?? a?.type).join(' ') : JSON.stringify(p)),
                    timestamp: p.timestamp || this.now(),
                    type: p.type === 'javascript' ? 'exception' : 'console',
                    url: p.source?.url ?? p.stackTrace?.callFrames?.[0]?.url
                });
                break;
            case 'network.beforeRequestSent':
                this.startRequest(key, {
                    method: p.request?.method || 'GET',
                    url: p.request?.url || '',
                    state: 'pending',
                    timestamp: p.timestamp || this.now()
                });
                if (typeof p.context === 'string')
                    this.openContext.set(key, p.context);
                break;
            case 'network.responseCompleted':
                if (!this.open.has(key)) {
                    // Missed the start (subscribed late): record it anyway.
                    this.startRequest(key, { method: p.request?.method || 'GET', url: p.request?.url || '', state: 'pending', timestamp: p.timestamp || this.now() });
                }
                this.finish(key, { state: 'complete', status: p.response?.status, statusText: p.response?.statusText }, p.timestamp);
                break;
            case 'network.fetchError':
                if (!this.open.has(key)) {
                    this.startRequest(key, { method: p.request?.method || 'GET', url: p.request?.url || '', state: 'pending', timestamp: p.timestamp || this.now() });
                }
                this.finish(key, { state: 'failed', error: p.errorText || 'fetch error' }, p.timestamp);
                break;
        }
    }
    // ---- Chrome DevTools Protocol ----
    static CDP_EVENTS = [
        'Runtime.consoleAPICalled',
        'Runtime.exceptionThrown',
        'Log.entryAdded',
        'Network.requestWillBeSent',
        'Network.responseReceived',
        'Network.loadingFinished',
        'Network.loadingFailed'
    ];
    /** CDP monotonic seconds -> wall-clock ms, anchored at the request's wallTime. */
    cdpEnd(requestId, timestamp) {
        const ev = this.open.get(requestId);
        const start = this.cdpStart.get(requestId);
        if (!ev || start === undefined || typeof timestamp !== 'number')
            return undefined;
        return ev.timestamp + (timestamp - start) * 1000;
    }
    onCDP(method, p) {
        switch (method) {
            case 'Runtime.consoleAPICalled':
                this.addLog({
                    level: p.type === 'warning' ? 'warn' : p.type || 'info',
                    text: (p.args || []).map(cdpArg).join(' '),
                    timestamp: p.timestamp || this.now(),
                    type: 'console',
                    url: p.stackTrace?.callFrames?.[0]?.url || undefined
                });
                break;
            case 'Runtime.exceptionThrown':
                this.addLog({
                    level: 'error',
                    text: cdpExceptionText(p.exceptionDetails),
                    timestamp: p.timestamp || this.now(),
                    type: 'exception',
                    url: p.exceptionDetails?.url || undefined
                });
                break;
            case 'Log.entryAdded':
                this.addLog({
                    level: p.entry?.level === 'warning' ? 'warn' : p.entry?.level || 'info',
                    text: p.entry?.text || '',
                    timestamp: p.entry?.timestamp || this.now(),
                    type: 'browser',
                    url: p.entry?.url || undefined
                });
                break;
            case 'Network.requestWillBeSent': {
                const id = p.requestId;
                // A redirect: the previous hop ends with the redirect response, and the new hop reuses the id.
                if (p.redirectResponse && this.open.has(id)) {
                    this.finish(id, { state: 'complete', status: p.redirectResponse.status, statusText: p.redirectResponse.statusText }, this.cdpEnd(id, p.timestamp));
                }
                this.startRequest(id, {
                    method: p.request?.method || 'GET',
                    url: p.request?.url || '',
                    state: 'pending',
                    resourceType: p.type,
                    timestamp: typeof p.wallTime === 'number' ? Math.round(p.wallTime * 1000) : this.now()
                });
                if (typeof p.timestamp === 'number')
                    this.cdpStart.set(id, p.timestamp);
                break;
            }
            case 'Network.responseReceived': {
                const ev = this.open.get(p.requestId);
                if (ev) {
                    ev.status = p.response?.status;
                    ev.statusText = p.response?.statusText;
                }
                break;
            }
            case 'Network.loadingFinished':
                this.finish(p.requestId, { state: 'complete' }, this.cdpEnd(p.requestId, p.timestamp));
                this.cdpStart.delete(p.requestId);
                break;
            case 'Network.loadingFailed':
                this.finish(p.requestId, { state: 'failed', error: p.canceled ? 'canceled' : p.blockedReason ? `blocked: ${p.blockedReason}` : p.errorText || 'failed' }, this.cdpEnd(p.requestId, p.timestamp));
                this.cdpStart.delete(p.requestId);
                break;
        }
    }
}
