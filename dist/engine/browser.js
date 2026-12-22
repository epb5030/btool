import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { BiDiClient } from '../protocols/bidi/client.js';
import { CDPClient } from '../protocols/cdp/client.js';
import { ProfileManager } from './profile.js';
import { Capture } from './capture.js';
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
        const binary = BrowserEngine.findBinary(browser);
        // A fixed port that something already listens on would connect us to the wrong browser.
        if (port !== 0 && (await BrowserEngine.isPortOpen(port))) {
            throw new Error(`Port ${port} is already in use (another browser or btool session?). Choose another --port, or omit it to pick a free one.`);
        }
        this.activeBrowser = browser;
        this.resolvedProfile = await ProfileManager.resolveProfile(browser, profile);
        const profileDir = this.resolvedProfile.path;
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
            await this.bidi.send('session.new', { capabilities: {} });
            // Get initial browsing context
            const tree = await this.bidi.send('browsingContext.getTree', {});
            if (tree && tree.contexts && tree.contexts.length > 0) {
                this.currentContextId = tree.contexts[0].context;
            }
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
            await this.cdp.attachToPage();
            await this.cdp.send('Page.enable');
            // Needed for Page.lifecycleEvent, which navigate() uses to wait for the right load.
            await this.cdp.send('Page.setLifecycleEventsEnabled', { enabled: true });
            await this.cdp.send('Runtime.enable');
            await this.cdp.send('DOM.enable');
            await this.cdp.send('Network.enable');
            // Log.entryAdded: the browser's own messages (CSP violations, failed loads, deprecations).
            await this.cdp.send('Log.enable');
            for (const event of Capture.CDP_EVENTS) {
                this.cdp.on(event, (params) => this.capture.onCDP(event, params));
            }
        }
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
            throw new Error('No active browser connection');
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
            throw new Error('No active browser connection');
        }
    }
    async click(target, waitForMs = 0) {
        const selector = toSelector(target);
        const script = `
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error("Element not found: " + ${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return true;
      })()
    `;
        await this.evaluate(script);
        if (waitForMs > 0) {
            await new Promise((r) => setTimeout(r, waitForMs));
        }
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
                    throw new Error('No active browser connection');
                const inFlight = this.capture.inFlight();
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
        const m = /^\/(.+)\/([a-z]*)$/.exec(pattern);
        if (m) {
            let re;
            try {
                re = new RegExp(m[1], m[2]);
            }
            catch (err) {
                throw new Error(`Invalid URL regex ${pattern}: ${err.message}`);
            }
            return (url) => re.test(url);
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
        return `(() => {
      let el;
      try { el = document.querySelector(${JSON.stringify(sel)}); }
      catch (e) { return { invalid: "Invalid selector " + ${JSON.stringify(sel)} + ": " + e.message }; }
      return { met: ${kind === 'gone' ? '!el' : '!!el'}, url: location.href };
    })()`;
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
        const script = `
      (() => {
        const selector = ${JSON.stringify(selector)};
        const value = ${JSON.stringify(value)};
        const el = document.querySelector(selector);
        if (!el) throw new Error("Element not found: " + selector);
        el.scrollIntoView({ block: 'center', inline: 'center' });

        if (el.disabled) throw new Error("Element is disabled: " + selector);
        const fire = (type, init) => el.dispatchEvent(
          type === 'input' ? new InputEvent('input', { bubbles: true, ...init }) : new Event(type, { bubbles: true })
        );
        const nativeSetter = (proto, prop) => Object.getOwnPropertyDescriptor(proto, prop).set;

        if (el instanceof HTMLSelectElement) {
          const opts = Array.from(el.options);
          const opt = opts.find(o => o.value === value) || opts.find(o => o.label.trim() === value.trim());
          if (!opt) throw new Error("No option with value or label " + JSON.stringify(value) + " in " + selector +
            ". Options: " + opts.map(o => JSON.stringify(o.value)).join(', '));
          el.focus();
          nativeSetter(HTMLSelectElement.prototype, 'value').call(el, opt.value);
          fire('input');
          fire('change');
          return { kind: 'select', value: opt.value };
        }

        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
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

        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          if (el.readOnly) throw new Error("Element is read-only: " + selector);
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          el.focus();
          nativeSetter(proto, 'value').call(el, value);
          fire('input', { inputType: 'insertText', data: value });
          fire('change');
          if (el.value !== value) {
            throw new Error("The " + (el.type || 'input') + " " + selector + " did not accept " + JSON.stringify(value) +
              " (its value is now " + JSON.stringify(el.value) + ")");
          }
          return { kind: el instanceof HTMLTextAreaElement ? 'textarea' : 'input[' + el.type + ']', value: el.value };
        }

        if (el.isContentEditable) {
          el.focus();
          const range = document.createRange();
          range.selectNodeContents(el);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          // insertText replaces the selection and fires beforeinput/input like typing.
          const inserted = value === ''
            ? document.execCommand('delete', false)
            : document.execCommand('insertText', false, value);
          if (!inserted || el.textContent !== value) {
            el.textContent = value;
            fire('input', { inputType: 'insertText', data: value });
          }
          return { kind: 'contenteditable', value: el.textContent };
        }

        throw new Error("Element can't be filled: " + selector + " is a <" + el.tagName.toLowerCase() +
          ">, not an input, textarea, select or contenteditable element");
      })()
    `;
        return await this.evaluate(script);
    }
    async tagElements() {
        const script = `
      (() => {
        document.querySelectorAll('.btool-badge').forEach(e => e.remove());
        document.querySelectorAll('[data-btool-id]').forEach(e => e.removeAttribute('data-btool-id'));

        const candidates = Array.from(document.querySelectorAll(
          'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="menuitem"], [onclick], summary'
        ));

        const items = [];
        let id = 1;

        for (const el of candidates) {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          if (rect.width === 0 || rect.height === 0 || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
            continue;
          }

          const tag = el.tagName.toLowerCase();
          let type = tag;
          if (tag === 'a') type = 'link';
          else if (tag === 'input') type = 'input[' + (el.type || 'text') + ']';
          else if (tag === 'button' || el.getAttribute('role') === 'button') type = 'button';

          let text = (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
          if (text.length > 80) text = text.slice(0, 77) + '...';

          el.setAttribute('data-btool-id', String(id));

          const badge = document.createElement('span');
          badge.className = 'btool-badge';
          badge.textContent = String(id);
          badge.style.position = 'absolute';
          badge.style.left = (window.scrollX + rect.left) + 'px';
          badge.style.top = (window.scrollY + rect.top) + 'px';
          badge.style.backgroundColor = '#ff4757';
          badge.style.color = '#ffffff';
          badge.style.fontSize = '11px';
          badge.style.fontWeight = 'bold';
          badge.style.padding = '1px 4px';
          badge.style.borderRadius = '3px';
          badge.style.zIndex = '2147483647';
          badge.style.pointerEvents = 'none';
          document.body.appendChild(badge);

          items.push({
            id,
            type,
            text,
            href: el.getAttribute('href') || undefined
          });
          id++;
        }

        return items;
      })()
    `;
        const res = await this.evaluate(script);
        return Array.isArray(res) ? res : [];
    }
    async getSnapshot() {
        const script = `
      (() => {
        // Hide the numbered badges from \`elements\` while reading the text, so their numbers
        // don't end up in the content; innerText skips display:none elements.
        const badges = Array.from(document.querySelectorAll('.btool-badge'));
        const saved = badges.map((b) => b.style.display);
        badges.forEach((b) => { b.style.display = 'none'; });
        try {
          return {
            title: document.title,
            url: window.location.href,
            content: document.body ? document.body.innerText : ""
          };
        } finally {
          badges.forEach((b, i) => { b.style.display = saved[i]; });
        }
      })()
    `;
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
            clip = await this.evaluate(`(() => {
        const sel = ${JSON.stringify(toSelector(options.selector))};
        const el = document.querySelector(sel);
        if (!el) throw new Error("Element not found: " + sel);
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) throw new Error("Element has no size, so there is nothing to capture: " + sel);
        return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
      })()`);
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
            throw new Error('No active browser connection');
        }
        if (!base64Data) {
            throw new Error('Failed to retrieve screenshot data from browser');
        }
        const bytes = Buffer.from(base64Data, 'base64');
        const targetPath = outputPath ? path.resolve(outputPath) : path.join(os.tmpdir(), `btool-screenshot-${Date.now()}.png`);
        await fs.writeFile(targetPath, bytes);
        return { path: targetPath, base64: base64Data, ...pngSize(bytes) };
    }
    async getCookies() {
        if (this.bidi) {
            try {
                const res = await this.bidi.send('storage.getCookies', {});
                return deserializeBiDiValue(res?.cookies || []);
            }
            catch {
                const raw = await this.evaluate('document.cookie');
                return String(raw || '').split(';').map((c) => c.trim()).filter(Boolean).map((c) => {
                    const [name, ...rest] = c.split('=');
                    return { name, value: rest.join('=') };
                });
            }
        }
        else if (this.cdp) {
            const res = await this.cdp.send('Network.getCookies');
            return res?.cookies || [];
        }
        return [];
    }
    async saveCookies(filePath) {
        const cookies = await this.getCookies();
        const absPath = path.resolve(filePath);
        await fs.writeFile(absPath, JSON.stringify(cookies, null, 2));
        return absPath;
    }
    async loadCookies(filePath) {
        const absPath = path.resolve(filePath);
        const data = JSON.parse(await fs.readFile(absPath, 'utf-8'));
        if (!Array.isArray(data))
            throw new Error('Cookies file must contain an array of cookies');
        let loaded = 0;
        for (const c of data) {
            if (this.bidi && c.name && c.value) {
                try {
                    await this.bidi.send('storage.setCookie', { cookie: c });
                    loaded++;
                }
                catch {
                    await this.evaluate(`document.cookie = ${JSON.stringify(`${c.name}=${c.value}; path=${c.path || '/'}`)}`);
                    loaded++;
                }
            }
            else if (this.cdp && c.name && c.value) {
                await this.cdp.send('Network.setCookie', c);
                loaded++;
            }
        }
        return loaded;
    }
    getLogs(clear = false) {
        return this.capture.getLogs(clear);
    }
    getNetwork(clear = false) {
        return this.capture.getNetwork(clear);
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
        this.currentContextId = null;
        this.activeBrowser = null;
        this.debugPort = null;
    }
}
