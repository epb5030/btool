import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { accessSync, constants as fsConstants, renameSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { BiDiClient } from '../protocols/bidi/client.js';
import { CDPClient } from '../protocols/cdp/client.js';
import { ProfileManager } from './profile.js';
import { Capture } from './capture.js';
import { withDeepDom } from './dom.js';
import { RouteTable, mockResponse } from './routes.js';
import { DownloadTracker, defaultDownloadDir, firefoxDownloadPrefs, uniquePath } from './downloads.js';
import { fromBiDiCookie, fromCdpCookie, normalizeCookie, toBiDiCookie, toCdpCookie } from './cookies.js';
import { A11Y_SCRIPT, formatA11y } from './a11y.js';
import { bidiChord, bidiClick, bidiHover, bidiType, bidiWheel, cdpChord, cdpClick, cdpHover, cdpType, cdpWheel } from './input.js';
function deserializeBiDiValue(remoteValue) {
    if (!remoteValue || typeof remoteValue !== 'object')
        return remoteValue;
    if ('type' in remoteValue) {
        switch (remoteValue.type) {
            case 'string':
            case 'number':
            case 'boolean':
                return remoteValue.value;
            case 'null':
                return null;
            case 'undefined':
                return undefined;
            case 'array':
                return (remoteValue.value || []).map(deserializeBiDiValue);
            case 'object': {
                const obj = {};
                for (const [k, v] of (remoteValue.value || [])) {
                    obj[k] = deserializeBiDiValue(v);
                }
                return obj;
            }
            default:
                return remoteValue.value !== undefined ? remoteValue.value : remoteValue;
        }
    }
    return remoteValue;
}
/** Turn a BiDi script.evaluate / CDP Runtime.evaluate exception into a readable message. */
export function describeBiDiException(details) {
    const exc = details?.exception;
    if (exc && exc.type === 'error' && details?.text)
        return details.text;
    if (details?.text)
        return details.text;
    const value = deserializeBiDiValue(exc);
    return typeof value === 'string' ? value : JSON.stringify(value ?? details ?? 'Unknown error');
}
export function describeCDPException(details) {
    const exc = details?.exception;
    if (exc?.description)
        return exc.description.split('\n')[0];
    if (exc && 'value' in exc)
        return typeof exc.value === 'string' ? exc.value : JSON.stringify(exc.value);
    return details?.text || 'Unknown error';
}
function isExecutable(file) {
    try {
        if (!statSync(file).isFile())
            return false;
        accessSync(file, fsConstants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
/** Resolve a bare command name against PATH, like `which`. */
function resolveOnPath(name) {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (!dir)
            continue;
        const full = path.join(dir, name);
        if (isExecutable(full))
            return full;
    }
    return null;
}
/** A wait that can't succeed by retrying (e.g. an invalid selector). */
class WaitAbort extends Error {
}
export const VIEWPORT_PRESETS = {
    mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
    tablet: { width: 820, height: 1180, deviceScaleFactor: 2, mobile: true },
    desktop: { width: 1280, height: 800, deviceScaleFactor: 1 }
};
/** "1280x800", a preset name, or "reset" (undefined). */
export function parseViewport(spec, scale) {
    const s = spec.trim().toLowerCase();
    if (s === 'reset')
        return undefined;
    const preset = VIEWPORT_PRESETS[s];
    if (preset)
        return scale === undefined ? { ...preset } : { ...preset, deviceScaleFactor: scale };
    const m = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/.exec(s);
    if (!m)
        throw new Error(`Bad viewport '${spec}': use WIDTHxHEIGHT (e.g. 1280x800), ${Object.keys(VIEWPORT_PRESETS).join(', ')} or reset`);
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (width < 50 || height < 50 || width > 10000 || height > 10000)
        throw new Error(`Viewport ${width}x${height} is out of range (50 to 10000)`);
    if (scale !== undefined && !(scale > 0 && scale <= 10))
        throw new Error(`Bad scale ${scale}: use a number above 0, up to 10`);
    return { width, height, deviceScaleFactor: scale ?? 1 };
}
const MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
/** Paper sizes in inches (CDP); BiDi takes centimetres. */
export const PAPER_FORMATS = {
    a4: { width: 8.27, height: 11.69 },
    a3: { width: 11.69, height: 16.54 },
    a5: { width: 5.83, height: 8.27 },
    letter: { width: 8.5, height: 11 },
    legal: { width: 8.5, height: 14 },
    tabloid: { width: 11, height: 17 }
};
export const DIALOG_MODES = ['default', 'accept', 'dismiss', 'manual'];
/** A numeric target is a btool element ID from `elements`; anything else is a CSS selector. */
export function toSelector(target) {
    const t = target.trim();
    return /^\d+$/.test(t) ? `[data-btool-id="${t}"]` : target;
}
/** Width and height from a PNG's IHDR chunk, if it is one. */
export function pngSize(bytes) {
    if (bytes.length < 24 || bytes.toString('ascii', 1, 4) !== 'PNG')
        return {};
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
/** Thrown when launch() is called while a browser is already running (or starting). */
export class BrowserAlreadyRunningError extends Error {
    browser;
    constructor(browser) {
        super(`A ${browser ?? 'browser'} session is already running. Stop it first, or start again with restart ` +
            `(CLI: btool start --restart; MCP: browser_start with restart: true).`);
        this.browser = browser;
        this.name = 'BrowserAlreadyRunningError';
    }
}
export class BrowserEngine {
    process = null;
    bidi = null;
    cdp = null;
    currentContextId = null;
    tempProfileDir = null;
    resolvedProfile = null;
    activeBrowser = null;
    /** The remote debugging port in use, once connected. */
    debugPort = null;
    /** Console messages, uncaught exceptions and network requests of the current session. */
    capture = new Capture();
    static BINARY_CANDIDATES = {
        zen: ['/usr/bin/zen-browser', '/usr/bin/zen', 'zen-browser', 'zen', '/opt/zen-browser/zen', '/opt/zen/zen'],
        firefox: ['/usr/bin/firefox', 'firefox'],
        brave: ['/usr/bin/brave-browser', '/usr/bin/brave', 'brave-browser', 'brave', '/opt/brave.com/brave/brave-browser']
    };
    /** An explicit binary (checked), else the usual one for the browser. */
    static binaryFor(type, override) {
        if (!override)
            return BrowserEngine.findBinary(type);
        if (!BrowserEngine.BINARY_CANDIDATES[type])
            BrowserEngine.findBinary(type); // throws: unknown browser
        const resolved = path.isAbsolute(override) || override.includes('/') ? (isExecutable(path.resolve(override)) ? path.resolve(override) : null) : resolveOnPath(override);
        if (!resolved)
            throw new Error(`The browser binary ${override} (from --binary or BTOOL_BINARY) is not an executable file`);
        return resolved;
    }
    static findBinary(type) {
        const candidates = BrowserEngine.BINARY_CANDIDATES[type];
        if (!candidates) {
            throw new Error(`Unknown browser '${type}'. Use one of: ${Object.keys(BrowserEngine.BINARY_CANDIDATES).join(', ')}`);
        }
        for (const bin of candidates) {
            const resolved = path.isAbsolute(bin) ? (isExecutable(bin) ? bin : null) : resolveOnPath(bin);
            if (resolved)
                return resolved;
        }
        throw new Error(`Could not find a ${type} executable. Looked for: ${candidates.join(', ')}`);
    }
    launching = false;
    closing = false;
    lost = null;
    /** Called when the browser goes away on its own after startup (closed, crashed or killed). */
    onBrowserLost;
    /** Why the last session ended on its own, until the next start. */
    get lostReason() {
        return this.lost;
    }
    /**
     * Whether a page's dialog is accepted (else dismissed). One left open blocks the page's
     * scripts, so every later command hung until it timed out (#34). An alert has only OK, and
     * accepting beforeunload lets navigate and tab close go ahead; confirm and prompt are
     * dismissed, the safe answer, as if the user pressed Cancel.
     */
    static acceptsDialog(kind) {
        return kind === 'alert' || kind === 'beforeunload';
    }
    // ---- Downloads (#44) ----
    downloads = null;
    /** BiDi: whether the browser reports finished downloads (browsingContext.downloadEnd). */
    bidiDownloadEvents = false;
    get downloadDir() {
        return this.downloads?.dir;
    }
    listDownloads() {
        return this.downloads?.all() ?? [];
    }
    /**
     * Brave: save each download under a temporary GUID name, then rename it to the suggested
     * name (made unique) when done, so the saved path is known and nothing is overwritten.
     */
    async watchCdpDownloads() {
        const cdp = this.cdp;
        const tracker = this.downloads;
        cdp.on('Browser.downloadWillBegin', (p) => tracker.begin(p.guid, p.url ?? '', p.suggestedFilename ?? ''));
        cdp.on('Browser.downloadProgress', (p) => {
            if (p.state === 'inProgress')
                tracker.progress(p.guid, p.receivedBytes, p.totalBytes);
            else if (p.state === 'canceled')
                tracker.cancel(p.guid);
            else if (p.state === 'completed') {
                const name = tracker.all().find((d) => d.id === p.guid)?.suggestedName ?? 'download';
                const from = path.join(tracker.dir, p.guid);
                // Pick the name and take it in one step: with an async rename, two downloads of the
                // same name finishing together both chose the same free name, and one overwrote the other.
                const to = uniquePath(tracker.dir, name);
                try {
                    renameSync(from, to);
                    tracker.complete(p.guid, to);
                }
                catch {
                    tracker.complete(p.guid, from);
                }
            }
        });
        await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: tracker.dir, eventsEnabled: true }, { browserLevel: true });
    }
    /**
     * Zen/Firefox: the profile prefs already point downloads at the folder. Newer builds also
     * take browser.setDownloadBehavior and report downloadEnd with the saved path; older ones
     * are watched through the folder instead.
     */
    async watchBiDiDownloads() {
        const bidi = this.bidi;
        const tracker = this.downloads;
        try {
            await bidi.send('browser.setDownloadBehavior', { downloadBehavior: { type: 'allowed', destinationFolder: tracker.dir } });
        }
        catch {
            // older build: the prefs do it
        }
        for (const event of ['browsingContext.downloadWillBegin', 'browsingContext.downloadEnd']) {
            try {
                await bidi.send('session.subscribe', { events: [event] });
                if (event === 'browsingContext.downloadEnd')
                    this.bidiDownloadEvents = true;
            }
            catch {
                // not supported by this build
            }
        }
        bidi.on('browsingContext.downloadWillBegin', (p) => tracker.begin(p.navigation ?? p.url, p.url ?? '', p.suggestedFilename ?? ''));
        bidi.on('browsingContext.downloadEnd', (p) => {
            const id = p.navigation ?? p.url;
            if (p.status === 'complete' && p.filepath)
                tracker.complete(id, p.filepath);
            else if (p.status === 'canceled')
                tracker.cancel(id);
        });
    }
    /** Wait for a download that finishes (or finished since the last wait) and return it. */
    async waitForDownload(timeoutMs = 30000) {
        const tracker = this.downloads;
        if (!tracker || !this.isActive)
            throw this.notConnected();
        const started = Date.now();
        while (true) {
            if (!this.isActive)
                throw this.notConnected();
            if (this.bidi && !this.bidiDownloadEvents)
                tracker.scanFolder();
            const d = tracker.take();
            if (d) {
                if (d.state === 'canceled')
                    throw new Error(`The download of ${d.suggestedName} (${d.url}) was canceled`);
                return { ...d, waitedMs: Date.now() - started };
            }
            if (Date.now() - started >= timeoutMs) {
                const busy = tracker.inProgress();
                throw new Error(`No download finished within ${timeoutMs}ms` + (busy.length
                    ? `; still downloading: ${busy.map((b) => `${b.suggestedName}${b.totalBytes ? ` (${b.bytes ?? 0} of ${b.totalBytes} bytes)` : ''}`).join(', ')}`
                    : ` (none started; downloads go to ${tracker.dir})`));
            }
            await new Promise((r) => setTimeout(r, 100));
        }
    }
    // ---- Request routes (#45) ----
    routes = new RouteTable();
    /** BiDi: the intercept id while routes exist. */
    bidiIntercept = null;
    bidiRouting = false;
    async addRoute(spec) {
        if (!this.bidi && !this.cdp)
            throw this.notConnected();
        const route = this.routes.add(spec);
        try {
            await this.syncInterception();
        }
        catch (err) {
            this.routes.remove(route.id);
            throw err;
        }
        return route;
    }
    async removeRoutes(ref) {
        const removed = this.routes.remove(ref);
        if (this.bidi || this.cdp)
            await this.syncInterception();
        return removed;
    }
    listRoutes() {
        return this.routes.list();
    }
    /** Intercept requests only while there is a route: interception slows every request down. */
    async syncInterception() {
        const on = this.routes.size > 0;
        if (this.bidi) {
            if (on && !this.bidiIntercept) {
                if (!this.bidiRouting) {
                    this.bidiRouting = true;
                    this.bidi.on('network.beforeRequestSent', (p) => this.onBiDiRequest(p));
                }
                const res = await this.bidi.send('network.addIntercept', { phases: ['beforeRequestSent'] });
                this.bidiIntercept = res?.intercept ?? null;
            }
            else if (!on && this.bidiIntercept) {
                const intercept = this.bidiIntercept;
                this.bidiIntercept = null;
                await this.bidi.send('network.removeIntercept', { intercept });
            }
            return;
        }
        for (const sessionId of this.cdpSessions.values())
            await this.syncCdpFetch(sessionId);
        for (const [targetId, attached] of this.cdpAttached) {
            if (this.cdpSessions.has(targetId))
                continue;
            const sessionId = await attached.catch(() => null);
            if (sessionId)
                await this.syncCdpFetch(sessionId);
        }
    }
    async syncCdpFetch(sessionId) {
        if (this.routes.size > 0) {
            await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }, { sessionId });
        }
        else {
            await this.cdp.send('Fetch.disable', {}, { sessionId }).catch(() => { });
        }
    }
    /** Fetch.requestPaused, from any tab: block, mock or let it through. */
    onCdpRequestPaused(p, sessionId) {
        const cdp = this.cdp;
        if (!cdp)
            return;
        const route = this.routes.match(p?.request?.url ?? '', p?.request?.method);
        const opts = { sessionId };
        if (!route) {
            cdp.send('Fetch.continueRequest', { requestId: p.requestId }, opts).catch(() => { });
            return;
        }
        if (p.networkId)
            this.capture.markRouted(p.networkId, `${route.action === 'block' ? 'blocked' : 'mocked'} by route ${route.id}`);
        if (route.action === 'block') {
            cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }, opts).catch(() => { });
            return;
        }
        const res = mockResponse(route);
        cdp.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: res.status, responseHeaders: res.headers, body: res.bodyBase64 }, opts).catch(() => { });
    }
    /** network.beforeRequestSent for an intercepted request: block, mock or let it through. */
    onBiDiRequest(p) {
        const bidi = this.bidi;
        if (!bidi || !p?.isBlocked)
            return;
        const request = p.request?.request;
        const route = this.routes.match(p.request?.url ?? '', p.request?.method);
        if (!route) {
            bidi.send('network.continueRequest', { request }).catch(() => { });
            return;
        }
        this.capture.markRouted(`${request}:${p.redirectCount ?? 0}`, `${route.action === 'block' ? 'blocked' : 'mocked'} by route ${route.id}`);
        if (route.action === 'block') {
            bidi.send('network.failRequest', { request }).catch(() => { });
            return;
        }
        const res = mockResponse(route);
        bidi.send('network.provideResponse', {
            request,
            statusCode: res.status,
            reasonPhrase: res.status === 200 ? 'OK' : '',
            headers: res.headers.map((h) => ({ name: h.name, value: { type: 'string', value: h.value } })),
            body: { type: 'base64', value: res.bodyBase64 }
        }).catch(() => { });
    }
    // ---- Viewport (#42) ----
    viewport;
    get viewportSetting() {
        return this.viewport ? { ...this.viewport } : undefined;
    }
    /** What the page sees: its window size and pixel ratio. */
    async measureViewport() {
        return this.evaluate('({ width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio, touch: navigator.maxTouchPoints > 0, userAgent: navigator.userAgent })');
    }
    /**
     * Emulate a screen size for every tab, the ones opened later included (undefined resets).
     * Brave: Emulation.setDeviceMetricsOverride, plus touch and a mobile user agent with
     * `mobile`. Zen/Firefox: browsingContext.setViewport, size and pixel ratio only.
     */
    async setViewport(viewport) {
        if (!this.bidi && !this.cdp)
            throw this.notConnected();
        this.viewport = viewport ? { deviceScaleFactor: 1, ...viewport } : undefined;
        if (this.bidi) {
            for (const context of [...this.tabOrder]) {
                try {
                    await this.applyBiDiViewport(context);
                }
                catch (err) {
                    // A context that closed without telling us (e.g. the one Firefox makes to print a
                    // PDF): forget it rather than fail. The current tab failing is a real error.
                    if (context === this.currentContextId || !/no such frame/i.test(String(err?.message)))
                        throw err;
                    this.onTabClosed(context);
                }
            }
            return { applied: this.viewportSetting, mobileEmulated: false };
        }
        for (const [, sessionId] of this.cdpSessions)
            await this.applyCdpViewport(sessionId);
        return { applied: this.viewportSetting, mobileEmulated: Boolean(this.viewport?.mobile) };
    }
    async applyBiDiViewport(context) {
        const v = this.viewport;
        await this.bidi.send('browsingContext.setViewport', {
            context,
            viewport: v ? { width: v.width, height: v.height } : null,
            devicePixelRatio: v ? v.deviceScaleFactor ?? 1 : null
        });
    }
    originalUserAgent;
    async applyCdpViewport(sessionId) {
        const cdp = this.cdp;
        const v = this.viewport;
        if (!v) {
            await cdp.send('Emulation.clearDeviceMetricsOverride', {}, { sessionId });
            await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }, { sessionId });
            if (this.originalUserAgent)
                await cdp.send('Emulation.setUserAgentOverride', { userAgent: this.originalUserAgent }, { sessionId });
            return;
        }
        await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: v.width,
            height: v.height,
            deviceScaleFactor: v.deviceScaleFactor ?? 1,
            mobile: Boolean(v.mobile)
        }, { sessionId });
        await cdp.send('Emulation.setTouchEmulationEnabled', v.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }, { sessionId });
        if (v.mobile || this.originalUserAgent) {
            if (!this.originalUserAgent) {
                const version = await cdp.send('Browser.getVersion', {}, { browserLevel: true });
                this.originalUserAgent = String(version?.userAgent ?? '');
            }
            await cdp.send('Emulation.setUserAgentOverride', { userAgent: v.mobile ? MOBILE_USER_AGENT : this.originalUserAgent }, { sessionId });
        }
    }
    // ---- Dialogs (#34, #40) ----
    dialogMode = 'default';
    dialogPromptText;
    pending = [];
    dialogWaiters = [];
    dialogSeq = 0;
    /**
     * default: alert/beforeunload accepted, confirm/prompt dismissed. accept / dismiss: every
     * dialog (a prompt gets `promptText`, else its default). manual: left open for
     * answerDialog(); until then commands on that tab are refused instead of hanging.
     */
    setDialogMode(mode, promptText) {
        if (!DIALOG_MODES.includes(mode))
            throw new Error(`Unknown dialog mode '${mode}': use ${DIALOG_MODES.join(', ')}`);
        this.dialogMode = mode;
        this.dialogPromptText = promptText;
    }
    get dialogSettings() {
        return this.dialogPromptText === undefined ? { mode: this.dialogMode } : { mode: this.dialogMode, promptText: this.dialogPromptText };
    }
    /** Dialogs left open (manual mode), oldest first. */
    pendingDialogs() {
        return this.pending.map(({ answer, ...d }) => ({ ...d, current: this.isCurrentTab(d.tab) }));
    }
    /** The open dialog that blocks the current tab, if any. */
    blockingDialog() {
        return this.pendingDialogs().find((d) => d.current);
    }
    /** Resolves when a dialog is left open in the current tab (manual mode). */
    nextDialog() {
        let waiter = () => { };
        const promise = new Promise((resolve) => { waiter = resolve; });
        this.dialogWaiters.push(waiter);
        return { promise, cancel: () => { this.dialogWaiters = this.dialogWaiters.filter((w) => w !== waiter); } };
    }
    /** Answer an open dialog: the current tab's, else the newest. */
    async answerDialog(accept, text) {
        if (this.pending.length === 0)
            throw new Error('No dialog is open');
        const d = this.pending.find((x) => this.isCurrentTab(x.tab)) ?? this.pending[this.pending.length - 1];
        await d.answer(accept, text);
        this.pending = this.pending.filter((x) => x !== d);
        this.capture.onDialog(d.type, d.message, `${accept ? 'accepted' : 'dismissed'} by hand${accept && text !== undefined ? ` with ${JSON.stringify(text)}` : ''}`);
        const { answer, ...info } = d;
        return info;
    }
    isCurrentTab(tab) {
        if (!tab)
            return false;
        if (this.bidi)
            return this.topContext(tab) === this.currentContextId;
        return tab === this.cdp?.targetId;
    }
    onDialogOpened(raw, tab, answer) {
        const type = raw?.type ?? 'alert';
        const message = raw?.message ?? '';
        if (this.dialogMode === 'manual') {
            const d = { id: ++this.dialogSeq, type, message, opened: Date.now() };
            if (tab)
                d.tab = tab;
            if (raw.defaultPrompt)
                d.defaultPrompt = raw.defaultPrompt;
            if (raw.url)
                d.url = raw.url;
            this.pending.push({ ...d, answer });
            this.capture.onDialog(type, message, 'left open', raw.url);
            if (this.isCurrentTab(tab)) {
                const waiters = this.dialogWaiters;
                this.dialogWaiters = [];
                for (const w of waiters)
                    w({ ...d, current: true });
            }
            return;
        }
        const accept = this.dialogMode === 'accept' || (this.dialogMode === 'default' && BrowserEngine.acceptsDialog(type));
        const text = accept && type === 'prompt' ? (this.dialogPromptText ?? raw.defaultPrompt) : undefined;
        this.capture.onDialog(type, message, accept ? (text !== undefined && type === 'prompt' ? `accepted with ${JSON.stringify(text)}` : 'accepted') : 'dismissed', raw.url);
        answer(accept, text).catch(() => { });
    }
    /** A dialog closed some other way (page navigated, tab closed): forget it. */
    onDialogClosed(tab) {
        this.pending = this.pending.filter((d) => d.tab !== tab);
    }
    onBiDiPrompt(p) {
        // The session's prompt handler may already have answered it (handler accept/dismiss).
        if (p?.handler === 'accept' || p?.handler === 'dismiss') {
            this.capture.onDialog(p.type, p.message, `${p.handler}ed by the browser`);
            return;
        }
        this.onDialogOpened({ type: p?.type, message: p?.message, defaultPrompt: p?.defaultValue }, p?.context, async (accept, text) => {
            const params = { context: p?.context, accept };
            if (text !== undefined)
                params.userText = text;
            await this.bidi?.send('browsingContext.handleUserPrompt', params);
        });
    }
    onCdpDialog(p, sessionId) {
        // Answer in the tab that opened it, which may not be the current one.
        this.onDialogOpened(p, this.targetOfSession(sessionId), async (accept, text) => {
            const params = { accept };
            if (text !== undefined)
                params.promptText = text;
            await this.cdp?.send('Page.handleJavaScriptDialog', params, { sessionId });
        });
    }
    /** CDP session id -> target (tab) id. */
    sessionTarget = new Map();
    targetOfSession(sessionId) {
        if (!sessionId)
            return this.cdp?.targetId ?? undefined;
        return this.sessionTarget.get(sessionId);
    }
    notConnected() {
        return new Error(this.lost
            ? `No active browser connection: ${this.lost}. Start it again with btool start (MCP: browser_start).`
            : 'No active browser connection');
    }
    /**
     * After startup, nothing else notices the browser exiting or its debugging connection
     * dropping. Without this the session kept looking active: every command failed, start
     * refused, and the temp profile stayed in /tmp until stop.
     */
    watchBrowser(child, browser) {
        const gone = (why) => {
            if (this.closing || this.launching || this.process !== child)
                return;
            this.lost = `${browser} ${why}`;
            this.onBrowserLost?.(this.lost);
            this.close().catch(() => { });
        };
        child.once('exit', (code, signal) => gone(`exited (${signal ? `signal ${signal}` : `exit code ${code}`})`));
        const client = this.bidi ?? this.cdp;
        if (client)
            client.onClose = () => gone('closed its debugging connection');
    }
    /** True while a browser is running or being started. */
    get isActive() {
        return this.launching || this.process !== null || this.bidi !== null || this.cdp !== null;
    }
    async launch(options) {
        // Checked before the try below: a refused second start must not close the running browser.
        if (this.isActive) {
            if (!options.restart || this.launching)
                throw new BrowserAlreadyRunningError(this.activeBrowser);
            await this.close();
        }
        this.launching = true;
        this.lost = null;
        this.capture.reset();
        try {
            await this.doLaunch(options);
        }
        catch (err) {
            // Never leave a half-started browser or its temp profile behind.
            await this.close();
            throw err;
        }
        finally {
            this.launching = false;
        }
    }
    async doLaunch(options) {
        const { browser, headless = false, profile, port = 0 } = options;
        const binary = BrowserEngine.binaryFor(browser, options.binary === undefined ? process.env.BTOOL_BINARY : options.binary ?? undefined);
        // A fixed port that something already listens on would connect us to the wrong browser.
        if (port !== 0 && (await BrowserEngine.isPortOpen(port))) {
            throw new Error(`Port ${port} is already in use (another browser or btool session?). Choose another --port, or omit it to pick a free one.`);
        }
        this.activeBrowser = browser;
        this.resolvedProfile = await ProfileManager.resolveProfile(browser, profile);
        const profileDir = this.resolvedProfile.path;
        const downloadDir = path.resolve(options.downloadDir ?? defaultDownloadDir());
        await fs.mkdir(downloadDir, { recursive: true });
        this.downloads = new DownloadTracker(downloadDir);
        this.downloads.snapshotFolder();
        if (browser === 'firefox' || browser === 'zen') {
            // profileDir is always btool's own clone or temp profile, never the user's live one.
            await fs.appendFile(path.join(profileDir, 'user.js'), firefoxDownloadPrefs(downloadDir));
        }
        const args = [];
        if (browser === 'firefox' || browser === 'zen') {
            if (headless)
                args.push('--headless');
            args.push('--no-remote');
            args.push('--profile', profileDir);
            // No --remote-allow-hosts/--remote-allow-origins: Firefox then accepts only connections
            // to localhost with no Origin header (what btool's own WebSocket sends), so web pages
            // can't reach the remote agent. '*' let any origin drive the browser.
            args.push('--remote-debugging-port', port.toString());
        }
        else if (browser === 'brave') {
            if (headless)
                args.push('--headless=new');
            args.push(`--user-data-dir=${profileDir}`);
            if (this.resolvedProfile.profileDirectory) {
                args.push(`--profile-directory=${this.resolvedProfile.profileDirectory}`);
            }
            args.push(`--remote-debugging-port=${port}`);
            args.push('--no-first-run', '--no-default-browser-check');
            // Open a blank page rather than the New Tab Page, whose own chrome:// requests would
            // fill the network log (and which may restore the cloned profile's last session).
            args.push('about:blank');
        }
        const child = spawn(binary, args, {
            stdio: ['ignore', 'ignore', 'pipe'],
            detached: true
        });
        this.process = child;
        // Keep the tail of stderr so launch failures can say why, and watch it for the line where
        // the browser reports its debugging endpoint (the only way to learn a port it picked itself).
        let stderrTail = '';
        let partialLine = '';
        let onEndpoint = () => { };
        const endpoint = new Promise((resolve) => { onEndpoint = resolve; });
        child.stderr?.on('data', (d) => {
            const text = d.toString();
            stderrTail = (stderrTail + text).slice(-4096);
            const lines = (partialLine + text).split('\n');
            partialLine = lines.pop() ?? '';
            for (const line of lines) {
                const url = BrowserEngine.parseEndpoint(browser, line);
                if (url)
                    onEndpoint(url);
            }
        });
        // Reject as soon as the browser fails to spawn or exits during startup,
        // instead of waiting out the port timeout (or crashing on an unhandled 'error').
        const startupWatch = {};
        const startupFailure = new Promise((_, reject) => {
            const describe = (what) => {
                const tail = stderrTail.trim().split('\n').slice(-10).join('\n');
                return new Error(`${browser} ${what}${tail ? `. Browser output:\n${tail}` : ''}`);
            };
            child.once('error', (err) => reject(describe(`failed to start (${binary}): ${err.message}`)));
            const exitHandler = (code, signal) => reject(describe(`exited during startup (${signal ? `signal ${signal}` : `exit code ${code}`})`));
            child.once('exit', exitHandler);
            startupWatch.stop = () => child.off('exit', exitHandler);
        });
        startupFailure.catch(() => { }); // handled via Promise.race below
        try {
            await Promise.race([this.connectProtocol(browser, port, endpoint), startupFailure]);
        }
        finally {
            startupWatch.stop?.();
        }
        this.watchBrowser(child, browser);
    }
    /**
     * The WebSocket URL a browser prints on stderr once its remote agent listens:
     * Firefox/Zen "WebDriver BiDi listening on ws://127.0.0.1:PORT",
     * Chromium/Brave "DevTools listening on ws://127.0.0.1:PORT/devtools/browser/ID".
     */
    static parseEndpoint(browser, line) {
        const re = browser === 'brave' ? /DevTools listening on (ws:\/\/\S+)/ : /WebDriver BiDi listening on (ws:\/\/\S+)/;
        return re.exec(line)?.[1] ?? null;
    }
    static async isPortOpen(port) {
        const net = await import('node:net');
        return new Promise((resolve) => {
            const socket = net.createConnection({ port, host: '127.0.0.1' });
            socket.once('connect', () => { socket.destroy(); resolve(true); });
            socket.once('error', () => { socket.destroy(); resolve(false); });
        });
    }
    async connectProtocol(browser, port, endpoint) {
        // With port 0 the browser picks a free port and reports it on stderr.
        let reported = null;
        if (port === 0) {
            let timer;
            reported = await Promise.race([
                endpoint,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Timed out waiting for the browser to report its remote debugging endpoint')), 15000);
                })
            ]).finally(() => clearTimeout(timer));
            port = Number(new URL(reported).port);
        }
        else {
            await this.waitForPort(port, 15000);
        }
        this.debugPort = port;
        if (browser === 'firefox' || browser === 'zen') {
            const bidiUrl = `ws://127.0.0.1:${port}/session`;
            this.bidi = new BiDiClient(bidiUrl);
            await this.bidi.connect();
            // Create session
            // Leave dialogs to btool (#40): by default a BiDi session dismisses every prompt itself,
            // so `dialog auto off` found nothing open and accept-mode answers never applied.
            try {
                await this.bidi.send('session.new', { capabilities: { alwaysMatch: { unhandledPromptBehavior: { default: 'ignore' } } } });
            }
            catch {
                await this.bidi.send('session.new', { capabilities: {} }); // a build without the capability
            }
            // Get initial browsing context (top-level contexts are the tabs)
            const tree = await this.bidi.send('browsingContext.getTree', {});
            this.tabOrder = (tree?.contexts || []).map((c) => c.context);
            // Iframes that already exist (later ones arrive as contextCreated), for network idle.
            const walk = (c) => {
                for (const child of c?.children || []) {
                    this.frameParent.set(child.context, c.context);
                    walk(child);
                }
            };
            (tree?.contexts || []).forEach(walk);
            if (this.tabOrder.length > 0) {
                this.currentContextId = this.tabOrder[0];
            }
            // Track tabs and popups as they open and close; answer dialogs.
            for (const event of ['browsingContext.contextCreated', 'browsingContext.contextDestroyed', 'browsingContext.userPromptOpened', 'browsingContext.userPromptClosed']) {
                try {
                    await this.bidi.send('session.subscribe', { events: [event] });
                }
                catch {
                    // not supported by this browser build
                }
            }
            this.bidi.on('browsingContext.contextCreated', (p) => {
                if (p?.parent) {
                    // an iframe: remember its parent, to tell which tab its requests belong to
                    this.frameParent.set(p.context, p.parent);
                    return;
                }
                this.onTabOpened(p.context, p.originalOpener ?? p.opener ?? null);
            });
            this.bidi.on('browsingContext.userPromptOpened', (p) => this.onBiDiPrompt(p));
            await this.watchBiDiDownloads();
            this.bidi.on('browsingContext.userPromptClosed', (p) => this.onDialogClosed(p?.context));
            this.bidi.on('browsingContext.contextDestroyed', (p) => {
                if (p?.parent) {
                    this.frameParent.delete(p.context);
                    return;
                }
                this.onTabClosed(p.context);
            });
            // Subscribe one event at a time: a build without one of them still gets the rest.
            for (const event of Capture.BIDI_EVENTS) {
                try {
                    await this.bidi.send('session.subscribe', { events: [event] });
                    this.bidi.on(event, (params) => this.capture.onBiDi(event, params));
                }
                catch {
                    // not supported by this browser build
                }
            }
        }
        else {
            const wsUrl = reported ?? (await CDPClient.discoverWebSocketUrl(port));
            this.cdp = new CDPClient(wsUrl);
            await this.cdp.connect();
            // The /json/version endpoint is browser-level; Page/Runtime/DOM only exist on a page session.
            const firstSession = await this.cdp.attachToPage();
            await this.enableCdpSession();
            this.cdpSessions.set(this.cdp.targetId, firstSession);
            this.sessionTarget.set(firstSession, this.cdp.targetId);
            for (const event of Capture.CDP_EVENTS) {
                this.cdp.on(event, (params) => this.capture.onCDP(event, params));
            }
            // Answer dialogs in every tab, current or not: one left open freezes its page.
            this.cdp.onAnySession('Page.javascriptDialogOpening', (p, sessionId) => this.onCdpDialog(p, sessionId));
            this.cdp.onAnySession('Fetch.requestPaused', (p, sessionId) => this.onCdpRequestPaused(p, sessionId));
            this.cdp.onAnySession('Page.javascriptDialogClosed', (_p, sessionId) => this.onDialogClosed(this.targetOfSession(sessionId)));
            // Track tabs and popups (browser-level events, so they arrive whichever tab is current).
            const { targetInfos = [] } = await this.cdp.send('Target.getTargets', {}, { browserLevel: true });
            this.tabOrder = targetInfos.filter((t) => t.type === 'page').map((t) => t.targetId);
            this.cdp.on('Target.targetCreated', (p) => {
                if (p?.targetInfo?.type !== 'page')
                    return;
                const id = p.targetInfo.targetId;
                // Attach at once, so a dialog in a tab btool never switched to is still answered;
                // otherwise that tab stays frozen and switching to it hangs.
                if (!this.cdpSessions.has(id))
                    this.cdpSessionFor(id).catch(() => { });
                this.onTabOpened(id, p.targetInfo.openerId ?? null);
            });
            this.cdp.on('Target.targetDestroyed', (p) => this.onTabClosed(p?.targetId));
            await this.watchCdpDownloads();
            await this.cdp.send('Target.setDiscoverTargets', { discover: true }, { browserLevel: true });
        }
    }
    /** Enable the domains btool uses on the CDP session commands currently go to. */
    async enableCdpSession() {
        const cdp = this.cdp;
        await cdp.send('Page.enable');
        // Needed for Page.lifecycleEvent, which navigate() uses to wait for the right load.
        await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true });
        await cdp.send('Runtime.enable');
        await cdp.send('DOM.enable');
        await cdp.send('Network.enable');
        // Log.entryAdded: the browser's own messages (CSP violations, failed loads, deprecations).
        await cdp.send('Log.enable');
        // A tab opened after `viewport` gets the same size, and the same routes.
        if (this.viewport && cdp.sessionId)
            await this.applyCdpViewport(cdp.sessionId);
        if (this.routes.size > 0 && cdp.sessionId)
            await this.syncCdpFetch(cdp.sessionId);
    }
    // ---- Tabs ----
    /** Tab ids (BiDi context ids / CDP target ids) in the order they opened. */
    tabOrder = [];
    /** CDP sessions already attached and enabled, by target id. */
    cdpSessions = new Map();
    /** CDP sessions attached with only Page enabled (enough to hear dialogs), by target id. */
    cdpAttached = new Map();
    /** One attach per tab, even when a new tab is followed while it is still being attached. */
    cdpSessionFor(targetId) {
        let attached = this.cdpAttached.get(targetId);
        if (!attached) {
            const cdp = this.cdp;
            attached = (async () => {
                const sessionId = await cdp.attachToTarget(targetId);
                this.sessionTarget.set(sessionId, targetId);
                // Page.enable makes the browser report dialogs on this session, including one already open.
                await cdp.send('Page.enable', {}, { sessionId });
                if (this.routes.size > 0)
                    await this.syncCdpFetch(sessionId);
                return sessionId;
            })();
            attached.catch(() => this.cdpAttached.delete(targetId));
            this.cdpAttached.set(targetId, attached);
        }
        return attached;
    }
    /** BiDi iframe context -> parent context. */
    frameParent = new Map();
    /** The tab (top-level context) a BiDi context belongs to. */
    topContext(ctx) {
        for (let i = 0; i < 50 && this.frameParent.has(ctx); i++)
            ctx = this.frameParent.get(ctx);
        return ctx;
    }
    /** Switch to popups (tabs opened by a page) as soon as they open. */
    followPopups = false;
    get currentTabId() {
        return this.bidi ? this.currentContextId : this.cdp?.targetId ?? null;
    }
    onTabOpened(id, opener) {
        if (!id || this.tabOrder.includes(id))
            return;
        this.tabOrder.push(id);
        if (this.followPopups && opener) {
            this.switchTab(id).catch(() => {
                // it may have closed already
            });
        }
    }
    onTabClosed(id) {
        if (!id)
            return;
        this.tabOrder = this.tabOrder.filter((t) => t !== id);
        this.cdpSessions.delete(id);
        this.cdpAttached.delete(id);
        this.onDialogClosed(id);
        // If the current tab went away (a popup closed itself), carry on in the last one left.
        if (id === this.currentTabId && this.tabOrder.length > 0) {
            this.switchTab(this.tabOrder[this.tabOrder.length - 1]).catch(() => { });
        }
    }
    /** The open tabs, in the order they opened, numbered from 1. */
    async listTabs() {
        if (this.bidi) {
            const tree = await this.bidi.send('browsingContext.getTree', { maxDepth: 0 });
            const contexts = tree?.contexts || [];
            const ordered = this.ordered(contexts.map((c) => c.context));
            const tabs = [];
            for (const [i, id] of ordered.entries()) {
                const c = contexts.find((x) => x.context === id);
                let title = '';
                try {
                    const r = await this.bidi.send('script.evaluate', { expression: 'document.title', target: { context: id }, awaitPromise: false }, { timeoutMs: 3000 });
                    title = r?.result?.value ?? '';
                }
                catch {
                    // a tab still loading, or one we can't script
                }
                tabs.push({ index: i + 1, id, url: c?.url ?? '', title, active: id === this.currentContextId, ...(c?.originalOpener ? { opener: c.originalOpener } : {}) });
            }
            return tabs;
        }
        if (this.cdp) {
            const { targetInfos = [] } = await this.cdp.send('Target.getTargets', {}, { browserLevel: true });
            const pages = targetInfos.filter((t) => t.type === 'page');
            return this.ordered(pages.map((t) => t.targetId)).map((id, i) => {
                const t = pages.find((x) => x.targetId === id);
                return { index: i + 1, id, url: t.url, title: t.title, active: id === this.cdp.targetId, ...(t.openerId ? { opener: t.openerId } : {}) };
            });
        }
        throw this.notConnected();
    }
    /** Sort ids by when btool saw them open; ones it missed go last. */
    ordered(ids) {
        for (const id of ids)
            if (!this.tabOrder.includes(id))
                this.tabOrder.push(id);
        this.tabOrder = this.tabOrder.filter((id) => ids.includes(id));
        return [...this.tabOrder];
    }
    /** A tab by number (1-based, as listed) or by id (or a unique prefix of one). */
    async resolveTab(ref) {
        const tabs = await this.listTabs();
        const text = String(ref).trim();
        if (/^\d+$/.test(text)) {
            const tab = tabs[Number(text) - 1];
            if (!tab)
                throw new Error(`No tab ${text}: there ${tabs.length === 1 ? 'is 1 tab' : `are ${tabs.length} tabs`}`);
            return tab;
        }
        const matches = tabs.filter((t) => t.id === text || t.id.startsWith(text));
        if (matches.length !== 1)
            throw new Error(matches.length ? `'${text}' matches several tabs` : `No tab with id '${text}'`);
        return matches[0];
    }
    /** Make a tab the one every other command acts on. */
    async switchTab(ref) {
        const tab = typeof ref === 'string' && this.tabOrder.includes(ref) && !/^\d+$/.test(ref)
            ? { index: this.tabOrder.indexOf(ref) + 1, id: ref, url: '', title: '', active: false }
            : await this.resolveTab(ref);
        if (this.bidi) {
            this.currentContextId = tab.id;
            if (this.viewport)
                await this.applyBiDiViewport(tab.id).catch(() => { });
            try {
                await this.bidi.send('browsingContext.activate', { context: tab.id });
            }
            catch {
                // not supported by every build; headless doesn't need it
            }
        }
        else if (this.cdp) {
            if (this.cdp.targetId !== tab.id) {
                let session = this.cdpSessions.get(tab.id);
                if (!session) {
                    session = await this.cdpSessionFor(tab.id);
                    this.cdp.useSession(tab.id, session);
                    await this.enableCdpSession();
                    this.cdpSessions.set(tab.id, session);
                }
                else {
                    this.cdp.useSession(tab.id, session);
                }
                // Requests the old tab still had in flight will never report back here.
                this.capture.abandonInFlight();
            }
            try {
                await this.cdp.send('Target.activateTarget', { targetId: tab.id }, { browserLevel: true });
            }
            catch {
                // headless
            }
        }
        else {
            throw this.notConnected();
        }
        return (await this.listTabs()).find((t) => t.id === tab.id) ?? { ...tab, active: true };
    }
    /** Open a new tab (and switch to it), optionally loading a URL. */
    async newTab(url) {
        let id;
        if (this.bidi) {
            const res = await this.bidi.send('browsingContext.create', { type: 'tab' });
            id = res.context;
        }
        else if (this.cdp) {
            const res = await this.cdp.send('Target.createTarget', { url: 'about:blank' }, { browserLevel: true });
            id = res.targetId;
        }
        else {
            throw this.notConnected();
        }
        if (!this.tabOrder.includes(id))
            this.tabOrder.push(id);
        await this.switchTab(id);
        if (url)
            await this.navigate(url);
        return this.resolveTab(id);
    }
    /** Close a tab (default: the current one). Closing the current tab switches to a neighbour. */
    async closeTab(ref) {
        const tabs = await this.listTabs();
        const tab = ref === undefined ? tabs.find((t) => t.active) : await this.resolveTab(ref);
        if (!tab)
            throw new Error('No current tab');
        if (tabs.length === 1)
            throw new Error('That is the only tab; use stop to close the browser');
        if (tab.active) {
            const i = tabs.findIndex((t) => t.id === tab.id);
            await this.switchTab((tabs[i - 1] ?? tabs[i + 1]).id);
        }
        if (this.bidi)
            await this.bidi.send('browsingContext.close', { context: tab.id });
        else
            await this.cdp.send('Target.closeTarget', { targetId: tab.id }, { browserLevel: true });
        this.tabOrder = this.tabOrder.filter((t) => t !== tab.id);
        this.cdpSessions.delete(tab.id);
        this.cdpAttached.delete(tab.id);
        const current = (await this.listTabs()).find((t) => t.active);
        return { closed: tab.id, current };
    }
    async waitForPort(port, timeoutMs) {
        const start = Date.now();
        const child = this.process;
        while (Date.now() - start < timeoutMs) {
            // Stop polling once the launch was aborted (browser exited or close() was called).
            if (!this.process || this.process !== child)
                throw new Error('Browser launch aborted');
            try {
                const net = await import('node:net');
                const socket = new net.Socket();
                await new Promise((resolve, reject) => {
                    socket.connect(port, '127.0.0.1', () => {
                        socket.destroy();
                        resolve();
                    });
                    socket.on('error', (err) => {
                        socket.destroy();
                        reject(err);
                    });
                });
                return;
            }
            catch {
                await new Promise((r) => setTimeout(r, 200));
            }
        }
        throw new Error(`Timed out waiting for browser remote debugging port ${port}`);
    }
    /**
     * Add a scheme only when the URL has none, so about:, data:, file: and chrome: URLs
     * pass through. "host:port" is not a scheme; localhost defaults to http.
     */
    static normalizeUrl(url) {
        const trimmed = url.trim();
        if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(trimmed))
            return trimmed;
        if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(trimmed))
            return `http://${trimmed}`;
        return `https://${trimmed}`;
    }
    async navigate(url) {
        const formattedUrl = BrowserEngine.normalizeUrl(url);
        if (this.bidi && this.currentContextId) {
            await this.bidi.send('browsingContext.navigate', {
                context: this.currentContextId,
                url: formattedUrl,
                wait: 'complete'
            });
        }
        else if (this.cdp) {
            await this.navigateCdp(this.cdp, formattedUrl);
        }
        else {
            throw this.notConnected();
        }
    }
    /**
     * Page.navigate returns once navigation starts, so wait for *this* navigation's load event,
     * like BiDi's wait: 'complete'. Page.loadEventFired carries no loaderId, so a load left over
     * from an earlier navigation could end the wait early; Page.lifecycleEvent can be matched to
     * the loaderId Page.navigate returns. Events may arrive before that reply, so they are buffered.
     */
    async navigateCdp(cdp, url, timeoutMs = 60000) {
        const loaded = new Set();
        let loaderId = null;
        let onLoaded = () => { };
        const lifecycle = (p) => {
            if (p?.name !== 'load')
                return;
            loaded.add(p.loaderId);
            if (p.loaderId === loaderId)
                onLoaded();
        };
        cdp.on('Page.lifecycleEvent', lifecycle);
        try {
            const res = await cdp.send('Page.navigate', { url });
            if (res?.errorText)
                throw new Error(`Navigation to ${url} failed: ${res.errorText}`);
            // Same-document navigation (e.g. #hash change): no new load event will fire.
            if (!res?.loaderId)
                return;
            loaderId = res.loaderId;
            if (loaded.has(res.loaderId))
                return;
            await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${url} to load`)), timeoutMs);
                onLoaded = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
        }
        finally {
            cdp.off('Page.lifecycleEvent', lifecycle);
        }
    }
    async evaluate(expression, options = {}) {
        if (this.bidi && this.currentContextId) {
            const result = await this.bidi.send('script.evaluate', {
                expression,
                target: { context: this.currentContextId },
                awaitPromise: true
            }, { timeoutMs: options.timeoutMs });
            // A thrown exception is a *successful* BiDi response with type 'exception'.
            if (result?.type === 'exception') {
                throw new Error(`Page script error: ${describeBiDiException(result.exceptionDetails)}`);
            }
            return deserializeBiDiValue(result?.result);
        }
        else if (this.cdp) {
            const result = await this.cdp.send('Runtime.evaluate', {
                expression,
                returnByValue: true,
                awaitPromise: true
            }, { timeoutMs: options.timeoutMs });
            // CDP likewise reports page exceptions in exceptionDetails, not as a protocol error.
            if (result?.exceptionDetails) {
                throw new Error(`Page script error: ${describeCDPException(result.exceptionDetails)}`);
            }
            return result?.result?.value;
        }
        else {
            throw this.notConnected();
        }
    }
    /**
     * Click like a user: scroll the element into view, check that it is what's under the
     * pointer at its center, then send real mouse events (pointerdown/mousedown/mouseup/click).
     * `method: 'js'` uses el.click() instead (the old behaviour; no pointer events).
     */
    async click(target, waitForMs = 0, options = {}) {
        if (options.method === 'js') {
            const selector = toSelector(target);
            await this.evaluate(withDeepDom(`
        const el = __find(${JSON.stringify(selector)});
        if (!el) throw new Error("Element not found: " + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        el.click();
        return true;
      `));
        }
        else {
            const { x, y } = await this.elementPoint(target, options.force);
            const button = options.button ?? 'left';
            const count = options.clickCount ?? 1;
            if (this.bidi)
                await this.performBiDi(bidiClick(x, y, button, count));
            else
                await this.dispatchCdp(cdpClick(x, y, button, count));
        }
        if (waitForMs > 0) {
            await new Promise((r) => setTimeout(r, waitForMs));
        }
    }
    async hover(target, options = {}) {
        const { x, y } = await this.elementPoint(target, options.force);
        if (this.bidi)
            await this.performBiDi(bidiHover(x, y));
        else
            await this.dispatchCdp(cdpHover(x, y));
    }
    /**
     * Type text with real key events (keydown/keypress/input/keyup per character), into `target`
     * (focused first, caret at the end, or everything selected with `clear`) or, with no target,
     * into whatever has focus. Returns the field's value afterwards when there is a target.
     */
    async type(target, text, options = {}) {
        if (target)
            await this.focusForTyping(target, Boolean(options.clear));
        const delay = options.delayMs ?? 0;
        if (this.bidi) {
            const [source] = bidiType(text);
            if (delay > 0) {
                const actions = [];
                source.actions.forEach((a, i) => {
                    actions.push(a);
                    if (a.type === 'keyUp' && i < source.actions.length - 1)
                        actions.push({ type: 'pause', duration: delay });
                });
                source.actions = actions;
            }
            await this.performBiDi([source]);
        }
        else {
            for (const ch of text) {
                await this.dispatchCdp(cdpType(ch));
                if (delay > 0)
                    await new Promise((r) => setTimeout(r, delay));
            }
        }
        if (!target)
            return {};
        const value = await this.evaluate(withDeepDom(`
      const el = __find(${JSON.stringify(toSelector(target))});
      return el ? ('value' in el ? String(el.value) : el.textContent) : undefined;
    `));
        return { value };
    }
    /** Press a key or chord ("Enter", "Escape", "Control+a", "Shift+Tab"), optionally on `target`. */
    async press(chord, target) {
        // Parse first, so a bad key name fails before anything is focused.
        const calls = this.bidi ? null : cdpChord(chord);
        const sources = this.bidi ? bidiChord(chord) : null;
        if (target)
            await this.focusForKeys(target);
        if (sources)
            await this.performBiDi(sources);
        else
            await this.dispatchCdp(calls);
    }
    /** Choose options of a <select> by value or visible label; several for a multiple select. */
    /**
     * Set the files of an <input type=file> (#41), as choosing them in the file picker would
     * (which automation can't drive): the browser fires input and change. Paths are resolved
     * here, so callers pass absolute ones (the CLI and MCP resolve them in their own cwd).
     */
    async upload(target, files) {
        if (files.length === 0)
            throw new Error('Give at least one file to upload');
        const paths = files.map((f) => path.resolve(f));
        for (const p of paths) {
            let stat;
            try {
                stat = statSync(p);
            }
            catch {
                throw new Error(`No such file: ${p}`);
            }
            if (!stat.isFile())
                throw new Error(`Not a file: ${p}`);
        }
        const selector = toSelector(target);
        const find = withDeepDom(`
      const selector = ${JSON.stringify(selector)};
      const el = __find(selector);
      if (!el) throw new Error("Element not found: " + selector);
      if (el.tagName !== 'INPUT' || el.type !== 'file') {
        throw new Error(selector + " is " + (el.tagName === 'INPUT' ? "an <input type=" + el.type + ">" : "a <" + el.tagName.toLowerCase() + ">") + ", not an <input type=file>");
      }
      if (el.disabled) throw new Error("Element is disabled: " + selector);
      if (${paths.length} > 1 && !el.multiple) throw new Error(selector + " takes one file (it has no multiple attribute)");
      return el;
    `);
        if (this.bidi && this.currentContextId) {
            const res = await this.bidi.send('script.evaluate', {
                expression: find,
                target: { context: this.currentContextId },
                awaitPromise: true,
                resultOwnership: 'root'
            });
            if (res?.type === 'exception')
                throw new Error(`Page script error: ${describeBiDiException(res.exceptionDetails)}`);
            const sharedId = res?.result?.sharedId;
            if (!sharedId)
                throw new Error(`Could not get a reference to ${selector}`);
            try {
                await this.bidi.send('input.setFiles', { context: this.currentContextId, element: { sharedId }, files: paths });
            }
            catch (err) {
                // An input inside an iframe belongs to the iframe's own context, not the tab's.
                if (!/no such element/i.test(String(err?.message)) || !(await this.setFilesInFrames(find, paths)))
                    throw err;
            }
        }
        else if (this.cdp) {
            const res = await this.cdp.send('Runtime.evaluate', { expression: find, returnByValue: false, awaitPromise: true });
            if (res?.exceptionDetails)
                throw new Error(`Page script error: ${describeCDPException(res.exceptionDetails)}`);
            const objectId = res?.result?.objectId;
            if (!objectId)
                throw new Error(`Could not get a reference to ${selector}`);
            try {
                await this.cdp.send('DOM.setFileInputFiles', { files: paths, objectId });
            }
            finally {
                this.cdp.send('Runtime.releaseObject', { objectId }).catch(() => { });
            }
        }
        else {
            throw this.notConnected();
        }
        return await this.evaluate(withDeepDom(`
      const el = __find(${JSON.stringify(selector)});
      return { files: Array.from(el ? el.files : []).map((f) => ({ name: f.name, size: f.size })) };
    `));
    }
    /** BiDi: find the input again from each iframe of the current tab and set the files there. */
    async setFilesInFrames(find, paths) {
        const top = this.currentContextId;
        for (const [frame] of this.frameParent) {
            if (this.topContext(frame) !== top)
                continue;
            let sharedId;
            try {
                const res = await this.bidi.send('script.evaluate', { expression: find, target: { context: frame }, awaitPromise: true, resultOwnership: 'root' });
                sharedId = res?.type === 'success' ? res.result?.sharedId : undefined;
            }
            catch {
                continue; // cross-origin or gone
            }
            if (!sharedId)
                continue;
            try {
                await this.bidi.send('input.setFiles', { context: frame, element: { sharedId }, files: paths });
                return true;
            }
            catch (err) {
                if (!/no such element/i.test(String(err?.message)))
                    throw err;
                // in a frame nested deeper: keep looking
            }
        }
        return false;
    }
    async select(target, values) {
        if (values.length === 0)
            throw new Error('Give at least one option value or label');
        const selector = toSelector(target);
        return await this.evaluate(withDeepDom(`
      const selector = ${JSON.stringify(selector)};
      const values = ${JSON.stringify(values)};
      const el = __find(selector);
      if (!el) throw new Error("Element not found: " + selector);
      if (el.tagName !== 'SELECT') throw new Error(selector + " is a <" + el.tagName.toLowerCase() + ">, not a <select>; use fill or type");
      if (el.disabled) throw new Error("Element is disabled: " + selector);
      if (values.length > 1 && !el.multiple) throw new Error(selector + " allows only one option");
      const opts = Array.from(el.options);
      const picked = values.map((v) => {
        const o = opts.find((o) => o.value === v) || opts.find((o) => o.label.trim() === v.trim());
        if (!o) throw new Error("No option with value or label " + JSON.stringify(v) + " in " + selector +
          ". Options: " + opts.map((o) => JSON.stringify(o.value)).join(', '));
        if (o.disabled) throw new Error("Option " + JSON.stringify(v) + " is disabled");
        return o;
      });
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      el.focus();
      for (const o of opts) o.selected = picked.includes(o);
      const W = __win(el);
      el.dispatchEvent(new W.Event('input', { bubbles: true }));
      el.dispatchEvent(new W.Event('change', { bubbles: true }));
      return { selected: Array.from(el.selectedOptions).map((o) => o.value) };
    `));
    }
    /**
     * Scroll: an element into view (`target`), the page to the top or bottom (`to`), or by a
     * wheel delta (`deltaX`/`deltaY`, real wheel events over `target` or the viewport's center).
     * Returns the window's scroll position afterwards.
     */
    async scroll(options) {
        const position = '({ scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) })';
        const wheel = options.deltaX !== undefined || options.deltaY !== undefined;
        if (options.to) {
            return await this.evaluate(`(() => { window.scrollTo({ top: ${options.to === 'top' ? 0 : 'document.documentElement.scrollHeight'}, behavior: 'instant' }); return ${position}; })()`);
        }
        if (!wheel) {
            if (!options.target)
                throw new Error('Scroll needs a target element, top/bottom, or a deltaX/deltaY');
            await this.elementPoint(options.target, true);
            return await this.evaluate(position);
        }
        // Scroll the target into view first (only if it isn't already, so the wheel delta still
        // starts from where the page is), then wheel over its center.
        const { x, y } = options.target
            ? await this.elementPoint(options.target, true, 'if-needed')
            : await this.evaluate('({ x: window.innerWidth / 2, y: window.innerHeight / 2 })');
        const before = JSON.stringify(await this.evaluate(position));
        if (this.bidi)
            await this.performBiDi(bidiWheel(x, y, options.deltaX ?? 0, options.deltaY ?? 0));
        else
            await this.dispatchCdp(cdpWheel(x, y, options.deltaX ?? 0, options.deltaY ?? 0));
        // Wheel scrolling is asynchronous (and may be smooth): wait for the position to settle.
        let last = before;
        let changed = false;
        let stable = 0;
        for (let i = 0; i < 40; i++) {
            await new Promise((r) => setTimeout(r, 25));
            const now = JSON.stringify(await this.evaluate(position));
            if (now !== last) {
                changed = true;
                stable = 0;
            }
            else {
                stable++;
            }
            last = now;
            // Settled after moving, or nothing moved at all (already at the end, or not scrollable).
            if ((changed && stable >= 3) || (!changed && stable >= 10))
                break;
        }
        return JSON.parse(last);
    }
    /**
     * Scroll `target` into view and return its center in viewport coordinates. Unless `force`,
     * refuses an element that is hidden, has no size, or is covered by another element there
     * (a click would hit the other element). A click on an element's <label> counts as on it.
     */
    async elementPoint(target, force = false, scroll = true) {
        const selector = toSelector(target);
        const res = await this.evaluate(withDeepDom(`
      const sel = ${JSON.stringify(selector)};
      const el = __find(sel);
      if (!el) throw new Error("Element not found: " + sel);
      ${scroll === 'if-needed'
            ? `{ const r = __rect(el); const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); }`
            : scroll ? "el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });" : ''}
      const box = __rect(el);
      if (box.width === 0 || box.height === 0) {
        return { error: "Element " + sel + " has no size (hidden, or display: none)" };
      }
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
        return { error: "Element " + sel + " is outside the viewport and could not be scrolled into view" };
      }
      const hit = __hit(x, y);
      const label = hit && hit.closest ? hit.closest('label') : null;
      const ok = hit && (__contains(el, hit) || (label && label.control === el));
      const describe = (n) => n ? "<" + n.tagName.toLowerCase() + (n.id ? "#" + n.id : "") +
        (typeof n.className === 'string' && n.className.trim() ? "." + n.className.trim().split(/\\s+/).join(".") : "") + ">" : "nothing";
      return { x, y, covered: ok ? null : describe(hit) };
    `));
        if (res?.error)
            throw new Error(`${res.error}. (The js click method, el.click(), works without a visible box.)`);
        if (res?.covered && !force) {
            throw new Error(`Element ${selector} is covered by ${res.covered} at (${Math.round(res.x)}, ${Math.round(res.y)}), ` +
                'so a click there would hit that instead. Close or wait out what covers it, or use force (click the point anyway) ' +
                'or the js method (el.click()).');
        }
        return { x: res.x, y: res.y };
    }
    /**
     * Focus an element to send keys to. Unlike focusForTyping it accepts read-only fields and any
     * focusable element (Tab, arrows, Ctrl+C there are normal), and leaves the selection alone.
     */
    async focusForKeys(target) {
        const selector = toSelector(target);
        await this.evaluate(withDeepDom(`
      const sel = ${JSON.stringify(selector)};
      const el = __find(sel);
      if (!el) throw new Error("Element not found: " + sel);
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      el.focus();
      const active = el.getRootNode().activeElement;
      if (active !== el && !(el.contains && el.contains(active))) {
        throw new Error("Could not focus " + sel + " (a <" + el.tagName.toLowerCase() + "> is not focusable; give it a tabindex, or press without --on)");
      }
      return true;
    `));
    }
    /** Focus a field for typing: caret at the end, or everything selected when `clear`. */
    async focusForTyping(target, clear) {
        const selector = toSelector(target);
        await this.evaluate(withDeepDom(`
      const sel = ${JSON.stringify(selector)};
      const el = __find(sel);
      if (!el) throw new Error("Element not found: " + sel);
      if (el.disabled) throw new Error("Element is disabled: " + sel);
      if (el.readOnly) throw new Error("Element is read-only: " + sel);
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      el.focus();
      // In an iframe or shadow tree, activeElement is tracked per document / shadow root.
      const active = el.getRootNode().activeElement;
      if (active !== el && !(el.contains && el.contains(active))) {
        throw new Error("Could not focus " + sel + " (a <" + el.tagName.toLowerCase() + "> is not focusable or editable)");
      }
      if ('value' in el && typeof el.value === 'string') {
        const end = el.value.length;
        // Some input types (email, number) have no selection API.
        try { el.setSelectionRange(${clear ? '0' : 'end'}, end); } catch (e) { if (${clear}) el.select && el.select(); }
      } else if (el.isContentEditable) {
        const range = el.ownerDocument.createRange();
        range.selectNodeContents(el);
        ${clear ? '' : 'range.collapse(false);'}
        const s = __win(el).getSelection();
        s.removeAllRanges();
        s.addRange(range);
      }
      return true;
    `));
    }
    async dispatchCdp(calls) {
        if (!this.cdp)
            throw this.notConnected();
        for (const c of calls)
            await this.cdp.send(c.method, c.params);
    }
    async performBiDi(actions) {
        if (!this.bidi || !this.currentContextId)
            throw this.notConnected();
        await this.bidi.send('input.performActions', { context: this.currentContextId, actions });
    }
    async waitForSelector(selector, timeoutMs = 30000) {
        await this.waitFor({ selector }, timeoutMs);
    }
    /**
     * Wait until a condition holds, polling from here rather than inside the page, so the wait
     * survives navigations (a promise inside the page dies with it). Exactly one condition:
     * - selector: an element matches (CSS or btool ID);
     * - gone: no element matches (e.g. a spinner went away);
     * - text: the page's visible text contains this string;
     * - url: the URL contains this string, or matches it as a /regex/flags;
     * - networkIdleMs: no request has been in flight for this many ms.
     */
    async waitFor(condition, timeoutMs = 30000, pollMs = 100) {
        const kinds = ['selector', 'gone', 'text', 'url', 'networkIdleMs'].filter((k) => condition[k] !== undefined);
        if (kinds.length !== 1) {
            throw new Error('Wait for exactly one of: selector, gone, text, url, networkIdleMs');
        }
        const kind = kinds[0];
        const started = Date.now();
        const deadline = started + timeoutMs;
        let lastError = null;
        let detail = null;
        let idleSince = null;
        const urlRegex = kind === 'url' ? BrowserEngine.urlMatcher(condition.url) : null;
        while (true) {
            let met = false;
            if (kind === 'networkIdleMs') {
                if (!this.isActive)
                    throw this.notConnected();
                // Only the current tab's requests: a background tab that keeps polling isn't this page.
                const inFlight = this.bidi
                    ? this.capture.inFlight((ctx) => ctx === undefined || this.topContext(ctx) === this.currentContextId)
                    : this.capture.inFlight();
                if (inFlight > 0)
                    idleSince = null;
                else
                    idleSince ??= Date.now();
                met = idleSince !== null && Date.now() - idleSince >= condition.networkIdleMs;
                detail = { inFlight };
            }
            else {
                try {
                    detail = await this.evaluate(BrowserEngine.waitCheckScript(kind, condition), { timeoutMs: 5000 });
                    if (detail?.invalid)
                        throw new WaitAbort(detail.invalid);
                    met = kind === 'url' ? urlRegex(String(detail?.url ?? '')) : Boolean(detail?.met);
                    lastError = null;
                }
                catch (err) {
                    if (err instanceof WaitAbort || /No active browser connection/.test(err?.message))
                        throw new Error(err.message);
                    // Most likely mid-navigation (the page's context went away); try again.
                    lastError = err?.message || String(err);
                }
            }
            if (met)
                return { condition: kind, waitedMs: Date.now() - started, ...(detail?.url ? { url: detail.url } : {}) };
            if (Date.now() >= deadline) {
                const what = kind === 'networkIdleMs' ? `the network to be idle for ${condition.networkIdleMs}ms (${detail?.inFlight ?? '?'} requests still in flight)`
                    : kind === 'url' ? `the URL to match ${condition.url} (it is ${detail?.url ?? 'unknown'})`
                        : kind === 'text' ? `text ${JSON.stringify(condition.text)}`
                            : kind === 'gone' ? `${condition.gone} to disappear`
                                : `selector: ${condition.selector}`;
                throw new Error(`Timeout after ${timeoutMs}ms waiting for ${what}${lastError ? ` (last error: ${lastError})` : ''}`);
            }
            await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
        }
    }
    /** "/re/flags" is a regex; anything else matches as a substring. */
    static urlMatcher(pattern) {
        // /regex/flags, but only with real flags: /account/profile is a path, not regex "account"
        // with flags "profile". Anything that isn't a valid regex is matched as plain text.
        const m = /^\/(.+)\/([dgimsuyv]*)$/.exec(pattern);
        if (m && new Set(m[2]).size === m[2].length) {
            try {
                const re = new RegExp(m[1], m[2].replace(/[gy]/g, ''));
                return (url) => re.test(url);
            }
            catch {
                // not a regex after all
            }
        }
        return (url) => url.includes(pattern);
    }
    static waitCheckScript(kind, c) {
        if (kind === 'url')
            return '({ url: location.href })';
        if (kind === 'text') {
            return `(() => ({ met: !!document.body && document.body.innerText.includes(${JSON.stringify(c.text)}), url: location.href }))()`;
        }
        const sel = toSelector(kind === 'gone' ? c.gone : c.selector);
        return withDeepDom(`
      let el;
      try { el = __find(${JSON.stringify(sel)}); }
      catch (e) { return { invalid: "Invalid selector " + ${JSON.stringify(sel)} + ": " + e.message }; }
      return { met: ${kind === 'gone' ? '!el' : '!!el'}, url: location.href };
    `);
    }
    /**
     * Set the value of an input, textarea, select, checkbox/radio or contenteditable element
     * the way a user would, so framework-controlled fields (React, Vue, ...) see the change:
     *
     * - text-like inputs and textareas go through the *native* value setter, which updates the
     *   value tracker React uses to detect changes, then fire `input` and `change`;
     * - selects pick the option by value, falling back to its visible label;
     * - checkboxes/radios take true/false (also on/off, yes/no, 1/0) and are toggled with a click;
     * - contenteditable elements are replaced with `insertText`, which fires beforeinput/input.
     *
     * Throws if the element is missing, disabled, read-only, or did not accept the value
     * (e.g. "abc" in a number input).
     */
    async fill(target, value) {
        const selector = toSelector(target);
        const script = withDeepDom(`
        const selector = ${JSON.stringify(selector)};
        const value = ${JSON.stringify(value)};
        const el = __find(selector);
        if (!el) throw new Error("Element not found: " + selector);
        el.scrollIntoView({ block: 'center', inline: 'center' });

        if (el.disabled) throw new Error("Element is disabled: " + selector);
        // Use the element's own window: in an iframe, its constructors and prototypes differ.
        const W = __win(el);
        const fire = (type, init) => el.dispatchEvent(
          type === 'input' ? new W.InputEvent('input', { bubbles: true, ...init }) : new W.Event(type, { bubbles: true })
        );
        const nativeSetter = (proto, prop) => Object.getOwnPropertyDescriptor(proto, prop).set;

        if (el instanceof W.HTMLSelectElement) {
          const opts = Array.from(el.options);
          const opt = opts.find(o => o.value === value) || opts.find(o => o.label.trim() === value.trim());
          if (!opt) throw new Error("No option with value or label " + JSON.stringify(value) + " in " + selector +
            ". Options: " + opts.map(o => JSON.stringify(o.value)).join(', '));
          el.focus();
          nativeSetter(W.HTMLSelectElement.prototype, 'value').call(el, opt.value);
          fire('input');
          fire('change');
          return { kind: 'select', value: opt.value };
        }

        if (el instanceof W.HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
          const v = value.trim().toLowerCase();
          let want;
          if (['true', 'on', 'yes', '1', 'checked'].includes(v)) want = true;
          else if (['false', 'off', 'no', '0', 'unchecked', ''].includes(v)) want = false;
          else throw new Error("Use true or false to fill the " + el.type + " " + selector);
          if (el.type === 'radio' && !want && el.checked) throw new Error("A radio button can't be unchecked; fill another one in its group");
          // A real click, so React/Vue handlers and the browser's own toggle logic both run.
          if (el.checked !== want) el.click();
          if (el.checked !== want) throw new Error("The page did not let " + selector + " change to " + want);
          return { kind: el.type, value: el.checked };
        }

        if (el instanceof W.HTMLInputElement || el instanceof W.HTMLTextAreaElement) {
          if (el.readOnly) throw new Error("Element is read-only: " + selector);
          const proto = el instanceof W.HTMLTextAreaElement ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
          el.focus();
          nativeSetter(proto, 'value').call(el, value);
          fire('input', { inputType: 'insertText', data: value });
          fire('change');
          if (el.value !== value) {
            throw new Error("The " + (el.type || 'input') + " " + selector + " did not accept " + JSON.stringify(value) +
              " (its value is now " + JSON.stringify(el.value) + ")");
          }
          return { kind: el instanceof W.HTMLTextAreaElement ? 'textarea' : 'input[' + el.type + ']', value: el.value };
        }

        if (el.isContentEditable) {
          el.focus();
          const range = el.ownerDocument.createRange();
          range.selectNodeContents(el);
          const sel = W.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          // insertText replaces the selection and fires beforeinput/input like typing.
          const inserted = value === ''
            ? el.ownerDocument.execCommand('delete', false)
            : el.ownerDocument.execCommand('insertText', false, value);
          if (!inserted || el.textContent !== value) {
            el.textContent = value;
            fire('input', { inputType: 'insertText', data: value });
          }
          return { kind: 'contenteditable', value: el.textContent };
        }

        throw new Error("Element can't be filled: " + selector + " is a <" + el.tagName.toLowerCase() +
          ">, not an input, textarea, select or contenteditable element");
    `);
        return await this.evaluate(script);
    }
    /**
     * Number the visible interactive elements (data-btool-id plus a badge) and list them.
     * Reaches into open shadow roots and same-origin iframes; IDs are unique across all of them
     * and work with click/fill/type. `where` says when an element is in an iframe or shadow tree.
     */
    async tagElements(options = {}) {
        const badges = options.badges !== false;
        const script = withDeepDom(`
      __findAll('.btool-badge').forEach(e => e.remove());
      __findAll('[data-btool-id]').forEach(e => e.removeAttribute('data-btool-id'));

      const SELECTOR = 'a[href], button, input, select, textarea, summary, [onclick], [contenteditable=""], [contenteditable="true"], ' +
        ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
          'textbox', 'searchbox', 'combobox', 'slider', 'spinbutton', 'treeitem'].map((r) => '[role="' + r + '"]').join(', ');
      const items = [];
      let id = 1;

      for (const root of __roots()) {
        for (const el of root.querySelectorAll(SELECTOR)) {
          if (el.type === 'hidden') continue;
          const W = __win(el);
          const rect = el.getBoundingClientRect();
          const style = W.getComputedStyle(el);
          if (rect.width === 0 || rect.height === 0 || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            continue;
          }

          const tag = el.tagName.toLowerCase();
          let type = tag;
          if (tag === 'a') type = 'link';
          else if (tag === 'input') type = 'input[' + (el.type || 'text') + ']';
          else if (tag === 'button' || el.getAttribute('role') === 'button') type = 'button';
          else if (el.isContentEditable && tag !== 'textarea') type = 'contenteditable';

          let text = (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
          if (text.length > 80) text = text.slice(0, 77) + '...';

          el.setAttribute('data-btool-id', String(id));
          const pushItem = () => {
            const item = { id, type, text, href: el.getAttribute('href') || undefined };
            const where = __where(el);
            if (where) item.where = where;
            items.push(item);
            id++;
          };

          // The badge goes in the element's own document, so it scrolls with it.
          if (!${badges}) { pushItem(); continue; }
          const doc = el.ownerDocument;
          const badge = doc.createElement('span');
          badge.className = 'btool-badge';
          badge.textContent = String(id);
          Object.assign(badge.style, {
            position: 'absolute', left: (W.scrollX + rect.left) + 'px', top: (W.scrollY + rect.top) + 'px',
            backgroundColor: '#ff4757', color: '#ffffff', fontSize: '11px', fontWeight: 'bold',
            padding: '1px 4px', borderRadius: '3px', zIndex: '2147483647', pointerEvents: 'none'
          });
          (doc.body || doc.documentElement).appendChild(badge);

          pushItem();
        }
      }

      return items;
    `);
        const res = await this.evaluate(script);
        return Array.isArray(res) ? res : [];
    }
    /**
     * A compact accessibility tree (see a11y.ts). Interactive elements are numbered first, as by
     * `elements` but without badges, so the tree's IDs work with click/type/fill.
     */
    async getA11ySnapshot() {
        await this.tagElements({ badges: false });
        const res = await this.evaluate(withDeepDom(`
      const r = (() => {${A11Y_SCRIPT}})();
      return { title: document.title, url: location.href, ...r };
    `));
        const tree = res?.tree ?? [];
        let text = formatA11y(tree);
        if (res?.truncated)
            text += `\n... (stopped after ${res.count} nodes)`;
        return { title: res?.title ?? '', url: res?.url ?? '', tree, text, count: res?.count ?? 0, truncated: Boolean(res?.truncated) };
    }
    /** Title, URL and visible text, including the text of same-origin iframes. */
    async getSnapshot() {
        const script = withDeepDom(`
      // Hide the numbered badges from \`elements\` while reading the text, so their numbers
      // don't end up in the content; innerText skips display:none elements.
      const badges = __findAll('.btool-badge');
      const saved = badges.map((b) => b.style.display);
      badges.forEach((b) => { b.style.display = 'none'; });
      try {
        let content = document.body ? document.body.innerText : "";
        for (const root of __roots()) {
          if (root === document || root.nodeType !== 9 || !root.body) continue;
          const frame = root.defaultView && root.defaultView.frameElement;
          const text = root.body.innerText.trim();
          if (text) content += "\\n\\n--- iframe " + ((frame && (frame.getAttribute('src') || frame.name)) || root.URL) + " ---\\n" + text;
        }
        return { title: document.title, url: window.location.href, content };
      } finally {
        badges.forEach((b, i) => { b.style.display = saved[i]; });
      }
    `);
        return await this.evaluate(script);
    }
    /**
     * Capture a PNG. By default the viewport; `fullPage` captures the whole document, and
     * `selector` (CSS or a btool element ID) just that element's box, scrolled into view.
     */
    async captureScreenshot(outputPath, options = {}) {
        if (options.fullPage && options.selector)
            throw new Error('Use either fullPage or selector, not both');
        // In document (CSS pixel) coordinates.
        let clip = null;
        if (options.selector) {
            clip = await this.evaluate(withDeepDom(`
        const sel = ${JSON.stringify(toSelector(options.selector))};
        const el = __find(sel);
        if (!el) throw new Error("Element not found: " + sel);
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) throw new Error("Element has no size, so there is nothing to capture: " + sel);
        const o = __offset(el);
        return { x: r.left + o.x + window.scrollX, y: r.top + o.y + window.scrollY, width: r.width, height: r.height };
      `));
        }
        else if (options.fullPage) {
            clip = await this.evaluate(`(() => {
        const d = document.documentElement, b = document.body || d;
        return {
          x: 0, y: 0,
          width: Math.max(d.scrollWidth, b.scrollWidth, d.clientWidth),
          height: Math.max(d.scrollHeight, b.scrollHeight, d.clientHeight)
        };
      })()`);
        }
        let base64Data;
        if (this.bidi && this.currentContextId) {
            const params = { context: this.currentContextId };
            if (clip) {
                params.origin = 'document';
                params.clip = { type: 'box', ...clip };
            }
            const result = await this.bidi.send('browsingContext.captureScreenshot', params);
            base64Data = result?.data;
        }
        else if (this.cdp) {
            const params = { format: 'png' };
            if (clip) {
                params.clip = { ...clip, scale: 1 };
                params.captureBeyondViewport = true;
            }
            const result = await this.cdp.send('Page.captureScreenshot', params);
            base64Data = result?.data;
        }
        else {
            throw this.notConnected();
        }
        if (!base64Data) {
            throw new Error('Failed to retrieve screenshot data from browser');
        }
        const bytes = Buffer.from(base64Data, 'base64');
        // No path and no file wanted (MCP shows the image inline): write nothing (#38).
        if (!outputPath && options.save === false)
            return { base64: base64Data, ...pngSize(bytes) };
        // No path: into this session's own temp dir, removed on stop (and by the sweep after a
        // crash), instead of a new btool-screenshot-*.png in /tmp each time that nothing removed.
        const temporary = !outputPath;
        const targetPath = outputPath ? path.resolve(outputPath) : path.join(await this.shotsDir(), `screenshot-${Date.now()}.png`);
        await fs.writeFile(targetPath, bytes);
        if (temporary)
            return { path: targetPath, temporary, base64: base64Data, ...pngSize(bytes) };
        return { path: targetPath, base64: base64Data, ...pngSize(bytes) };
    }
    /** Every cookie in the browser, in btool's own format (see cookies.ts). */
    async getCookies() {
        if (this.bidi) {
            try {
                const res = await this.bidi.send('storage.getCookies', {});
                return (res?.cookies || []).map(fromBiDiCookie);
            }
            catch {
                // A build without storage.getCookies: only the current page's script-visible cookies.
                const raw = await this.evaluate('document.cookie');
                return String(raw || '').split(';').map((c) => c.trim()).filter(Boolean).map((c) => {
                    const [name, ...rest] = c.split('=');
                    return normalizeCookie({ name, value: rest.join('=') });
                });
            }
        }
        else if (this.cdp) {
            // Network.getCookies only returns the current page's cookies (#36); these are browser-wide.
            let res;
            try {
                res = await this.cdp.send('Storage.getCookies', {}, { browserLevel: true });
            }
            catch {
                res = await this.cdp.send('Network.getAllCookies');
            }
            return (res?.cookies || []).map(fromCdpCookie);
        }
        throw this.notConnected();
    }
    /** Written 0600: the file can hold login sessions. */
    async saveCookies(filePath) {
        const cookies = await this.getCookies();
        const absPath = path.resolve(filePath);
        // Made private before anything is written: open's mode only applies to a new file.
        const file = await fs.open(absPath, 'w', 0o600);
        try {
            await file.chmod(0o600);
            await file.writeFile(JSON.stringify(cookies, null, 2) + '\n');
        }
        finally {
            await file.close();
        }
        return { path: absPath, count: cookies.length };
    }
    /**
     * Load a file saved by either browser (or an older btool). Each cookie that can't be set is
     * reported rather than skipped or half-set through document.cookie (#37).
     */
    async loadCookies(filePath) {
        if (!this.bidi && !this.cdp)
            throw this.notConnected();
        const absPath = path.resolve(filePath);
        const data = JSON.parse(await fs.readFile(absPath, 'utf-8'));
        if (!Array.isArray(data))
            throw new Error('Cookies file must contain an array of cookies');
        // A cookie saved without a domain (document.cookie fallback) goes to the current page.
        let pageUrl;
        if (data.some((c) => !c?.domain)) {
            try {
                pageUrl = String(await this.evaluate('location.href'));
            }
            catch {
                // no page to take it from: those cookies fail below
            }
        }
        let pageHost;
        try {
            pageHost = pageUrl ? new URL(pageUrl).hostname || undefined : undefined;
        }
        catch {
            pageHost = undefined;
        }
        let loaded = 0;
        const failed = [];
        for (const raw of data) {
            let cookie;
            try {
                cookie = normalizeCookie(raw);
                if (this.bidi) {
                    await this.bidi.send('storage.setCookie', { cookie: toBiDiCookie(cookie, pageHost) });
                }
                else {
                    if (!cookie.domain && !pageHost)
                        throw new Error('no domain, and the current page has none to use');
                    const res = await this.cdp.send('Network.setCookie', toCdpCookie(cookie, pageUrl));
                    if (res?.success === false)
                        throw new Error('the browser refused it');
                }
                loaded++;
            }
            catch (err) {
                const failure = { name: cookie?.name ?? String(raw?.name ?? '?'), error: String(err?.message ?? err).split('\n')[0] };
                const domain = cookie?.domain ?? raw?.domain;
                if (domain)
                    failure.domain = domain;
                failed.push(failure);
            }
        }
        return { loaded, failed };
    }
    getLogs(clear = false, errorsOnly = false) {
        return this.capture.getLogs(clear, errorsOnly);
    }
    getNetwork(clear = false, failedOnly = false) {
        return this.capture.getNetwork(clear, failedOnly);
    }
    /**
     * SIGTERM the browser's process group and wait for it to exit (SIGKILL after a grace
     * period), so the temp profile isn't deleted while the browser is still writing to it.
     */
    static async terminate(child, graceMs = 5000) {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid)
            return;
        const exited = new Promise((resolve) => child.once('exit', () => resolve()));
        const signal = (sig) => {
            try {
                process.kill(-child.pid, sig);
            }
            catch {
                try {
                    child.kill(sig);
                }
                catch {
                    // already gone
                }
            }
        };
        signal('SIGTERM');
        let timer;
        const timedOut = await Promise.race([
            exited.then(() => false),
            new Promise((resolve) => { timer = setTimeout(() => resolve(true), graceMs); })
        ]);
        clearTimeout(timer);
        if (timedOut) {
            signal('SIGKILL');
            await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
        }
    }
    async close() {
        this.closing = true;
        try {
            await this.closeNow();
        }
        finally {
            this.closing = false;
        }
    }
    /**
     * Save the current page as a PDF (#43). With no path, it goes to the session's temp dir,
     * like a screenshot, and is removed on stop. Brave can only print headless.
     */
    async savePdf(outputPath, options = {}) {
        const formatName = (options.format ?? 'letter').toLowerCase();
        const paper = PAPER_FORMATS[formatName];
        if (!paper)
            throw new Error(`Unknown paper format '${options.format}': use ${Object.keys(PAPER_FORMATS).map((f) => f[0].toUpperCase() + f.slice(1)).join(', ')}`);
        let data;
        if (this.bidi && this.currentContextId) {
            const cm = (inches) => Math.round(inches * 2.54 * 100) / 100;
            const res = await this.bidi.send('browsingContext.print', {
                context: this.currentContextId,
                orientation: options.landscape ? 'landscape' : 'portrait',
                background: Boolean(options.printBackground),
                page: { width: cm(paper.width), height: cm(paper.height) }
            });
            data = res?.data;
        }
        else if (this.cdp) {
            try {
                const res = await this.cdp.send('Page.printToPDF', {
                    landscape: Boolean(options.landscape),
                    printBackground: Boolean(options.printBackground),
                    paperWidth: paper.width,
                    paperHeight: paper.height
                });
                data = res?.data;
            }
            catch (err) {
                if (/not implemented|printToPDF is not available/i.test(String(err?.message))) {
                    throw new Error('Brave can only save PDFs when headless: start it without --headful');
                }
                throw err;
            }
        }
        else {
            throw this.notConnected();
        }
        if (!data)
            throw new Error('The browser returned no PDF data');
        const bytes = Buffer.from(data, 'base64');
        const temporary = !outputPath;
        const target = outputPath ? path.resolve(outputPath) : path.join(await this.shotsDir(), `page-${Date.now()}.pdf`);
        await fs.writeFile(target, bytes);
        // A rough page count: each page object is "/Type /Page" (not /Pages).
        const pages = (bytes.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) || []).length || undefined;
        const result = { path: target, bytes: bytes.length };
        if (temporary)
            result.temporary = true;
        if (pages)
            result.pages = pages;
        return result;
    }
    shots = null;
    /** Cached as a promise, so screenshots taken at the same time share one dir. */
    shotsDir() {
        this.shots ??= ProfileManager.createOwnedTempDir('btool-shots-');
        return this.shots;
    }
    async closeNow() {
        if (this.bidi) {
            this.bidi.close();
            this.bidi = null;
        }
        if (this.cdp) {
            this.cdp.close();
            this.cdp = null;
        }
        if (this.process) {
            await BrowserEngine.terminate(this.process);
            this.process = null;
        }
        if (this.resolvedProfile?.isEphemeral) {
            try {
                await fs.rm(this.resolvedProfile.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
            }
            catch {
                // ignore cleanup error
            }
            this.resolvedProfile = null;
        }
        if (this.shots) {
            const dir = await this.shots.catch(() => null);
            this.shots = null;
            if (dir)
                await fs.rm(dir, { recursive: true, force: true }).catch(() => { });
        }
        this.currentContextId = null;
        this.activeBrowser = null;
        this.debugPort = null;
        this.tabOrder = [];
        this.cdpSessions.clear();
        this.cdpAttached.clear();
        this.sessionTarget.clear();
        this.pending = [];
        this.viewport = undefined;
        this.originalUserAgent = undefined;
        this.routes = new RouteTable();
        this.downloads = null;
        this.bidiDownloadEvents = false;
        this.bidiIntercept = null;
        this.bidiRouting = false;
        this.frameParent.clear();
    }
}
