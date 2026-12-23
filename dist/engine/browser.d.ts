import { Capture, LogEntry, NetworkEvent } from './capture.js';
import { Route, RouteSpec } from './routes.js';
import { Download } from './downloads.js';
import { CookieLoadFailure, StoredCookie } from './cookies.js';
import { A11yNode } from './a11y.js';
import { MouseButton } from './input.js';
/** Turn a BiDi script.evaluate / CDP Runtime.evaluate exception into a readable message. */
export declare function describeBiDiException(details: any): string;
export declare function describeCDPException(details: any): string;
export type BrowserType = 'zen' | 'firefox' | 'brave';
export interface TabInfo {
    /** 1-based, in the order the tabs opened. */
    index: number;
    id: string;
    url: string;
    title: string;
    active: boolean;
    /** The tab that opened this one (a popup). */
    opener?: string;
}
export interface ClickOptions {
    /** mouse (default): real pointer events at the element's center. js: el.click(). */
    method?: 'mouse' | 'js';
    button?: MouseButton;
    /** 2 for a double click. */
    clickCount?: number;
    /** Click the element's center even if something else covers it. */
    force?: boolean;
}
export interface TypeOptions {
    /** Select the field's existing content first, so the text replaces it. */
    clear?: boolean;
    /** Pause between keystrokes. */
    delayMs?: number;
}
export interface ScrollOptions {
    target?: string;
    to?: 'top' | 'bottom';
    deltaX?: number;
    deltaY?: number;
}
export interface WaitCondition {
    selector?: string;
    gone?: string;
    text?: string;
    url?: string;
    networkIdleMs?: number;
}
export interface WaitResult {
    condition: keyof WaitCondition;
    waitedMs: number;
    url?: string;
}
export interface Viewport {
    width: number;
    height: number;
    /** Device pixel ratio. Default 1. */
    deviceScaleFactor?: number;
    /** Touch, a mobile user agent and the mobile meta-viewport behaviour (Brave only; see setViewport). */
    mobile?: boolean;
}
export declare const VIEWPORT_PRESETS: Record<string, Viewport>;
/** "1280x800", a preset name, or "reset" (undefined). */
export declare function parseViewport(spec: string, scale?: number): Viewport | undefined;
/** Paper sizes in inches (CDP); BiDi takes centimetres. */
export declare const PAPER_FORMATS: Record<string, {
    width: number;
    height: number;
}>;
export interface PdfOptions {
    landscape?: boolean;
    /** Print background colours and images. Default false, as in a browser's print dialog. */
    printBackground?: boolean;
    /** A key of PAPER_FORMATS (any case). Default letter. */
    format?: string;
}
export declare const DIALOG_MODES: readonly ["default", "accept", "dismiss", "manual"];
export type DialogMode = (typeof DIALOG_MODES)[number];
export interface PendingDialog {
    id: number;
    type: string;
    message: string;
    defaultPrompt?: string;
    url?: string;
    /** Tab (BiDi context / CDP target) it belongs to. */
    tab?: string;
    /** In the current tab: commands there are refused until it is answered. */
    current?: boolean;
    opened: number;
}
export interface ScreenshotOptions {
    /** The whole scrollable document, not just the viewport. */
    fullPage?: boolean;
    /** Only this element (CSS selector or numeric btool ID from `elements`). */
    selector?: string;
    /** With no output path: false writes no file and only returns the image. Default true. */
    save?: boolean;
}
/** A numeric target is a btool element ID from `elements`; anything else is a CSS selector. */
export declare function toSelector(target: string): string;
/** Width and height from a PNG's IHDR chunk, if it is one. */
export declare function pngSize(bytes: Buffer): {
    width?: number;
    height?: number;
};
export interface LaunchOptions {
    browser: BrowserType;
    headless?: boolean;
    profile?: string;
    /** Remote debugging port. Omit (or 0) to let the browser pick a free one. */
    port?: number;
    /** Close an already-running browser first instead of refusing to start. */
    restart?: boolean;
    /** Where downloads are saved (#44). Default: defaultDownloadDir(), which survives stop. */
    downloadDir?: string;
    /**
     * The browser executable, instead of looking for the usual one (#39): e.g. Firefox for
     * `zen`, or Chromium/Chrome for `brave`. Omitted: the BTOOL_BINARY environment variable.
     * null: the usual binary (the daemon passes the client's choice, never its own environment,
     * which may be from an earlier start).
     */
    binary?: string | null;
}
/** Thrown when launch() is called while a browser is already running (or starting). */
export declare class BrowserAlreadyRunningError extends Error {
    readonly browser: BrowserType | null;
    constructor(browser: BrowserType | null);
}
export declare class BrowserEngine {
    private process;
    private bidi;
    private cdp;
    private currentContextId;
    private tempProfileDir;
    private resolvedProfile;
    activeBrowser: BrowserType | null;
    /** The remote debugging port in use, once connected. */
    debugPort: number | null;
    /** Console messages, uncaught exceptions and network requests of the current session. */
    readonly capture: Capture;
    static readonly BINARY_CANDIDATES: Record<BrowserType, string[]>;
    /** An explicit binary (checked), else the usual one for the browser. */
    static binaryFor(type: BrowserType, override?: string): string;
    static findBinary(type: BrowserType): string;
    private launching;
    private closing;
    private lost;
    /** Called when the browser goes away on its own after startup (closed, crashed or killed). */
    onBrowserLost?: (reason: string) => void;
    /** Why the last session ended on its own, until the next start. */
    get lostReason(): string | null;
    /**
     * Whether a page's dialog is accepted (else dismissed). One left open blocks the page's
     * scripts, so every later command hung until it timed out (#34). An alert has only OK, and
     * accepting beforeunload lets navigate and tab close go ahead; confirm and prompt are
     * dismissed, the safe answer, as if the user pressed Cancel.
     */
    static acceptsDialog(kind: string): boolean;
    private downloads;
    /** BiDi: whether the browser reports finished downloads (browsingContext.downloadEnd). */
    private bidiDownloadEvents;
    get downloadDir(): string | undefined;
    listDownloads(): Download[];
    /**
     * Brave: save each download under a temporary GUID name, then rename it to the suggested
     * name (made unique) when done, so the saved path is known and nothing is overwritten.
     */
    private watchCdpDownloads;
    /**
     * Zen/Firefox: the profile prefs already point downloads at the folder. Newer builds also
     * take browser.setDownloadBehavior and report downloadEnd with the saved path; older ones
     * are watched through the folder instead.
     */
    private watchBiDiDownloads;
    /** Wait for a download that finishes (or finished since the last wait) and return it. */
    waitForDownload(timeoutMs?: number): Promise<Download & {
        waitedMs: number;
    }>;
    private routes;
    /** BiDi: the intercept id while routes exist. */
    private bidiIntercept;
    private bidiRouting;
    addRoute(spec: RouteSpec): Promise<Route>;
    removeRoutes(ref?: string | number): Promise<number>;
    listRoutes(): Route[];
    /** Intercept requests only while there is a route: interception slows every request down. */
    private syncInterception;
    private syncCdpFetch;
    /** Fetch.requestPaused, from any tab: block, mock or let it through. */
    private onCdpRequestPaused;
    /** network.beforeRequestSent for an intercepted request: block, mock or let it through. */
    private onBiDiRequest;
    private viewport;
    get viewportSetting(): Viewport | undefined;
    /** What the page sees: its window size and pixel ratio. */
    measureViewport(): Promise<{
        width: number;
        height: number;
        deviceScaleFactor: number;
        touch: boolean;
        userAgent: string;
    }>;
    /**
     * Emulate a screen size for every tab, the ones opened later included (undefined resets).
     * Brave: Emulation.setDeviceMetricsOverride, plus touch and a mobile user agent with
     * `mobile`. Zen/Firefox: browsingContext.setViewport, size and pixel ratio only.
     */
    setViewport(viewport: Viewport | undefined): Promise<{
        applied: Viewport | undefined;
        mobileEmulated: boolean;
    }>;
    private applyBiDiViewport;
    private originalUserAgent;
    private applyCdpViewport;
    private dialogMode;
    private dialogPromptText;
    private pending;
    private dialogWaiters;
    private dialogSeq;
    /**
     * default: alert/beforeunload accepted, confirm/prompt dismissed. accept / dismiss: every
     * dialog (a prompt gets `promptText`, else its default). manual: left open for
     * answerDialog(); until then commands on that tab are refused instead of hanging.
     */
    setDialogMode(mode: DialogMode, promptText?: string): void;
    get dialogSettings(): {
        mode: DialogMode;
        promptText?: string;
    };
    /** Dialogs left open (manual mode), oldest first. */
    pendingDialogs(): PendingDialog[];
    /** The open dialog that blocks the current tab, if any. */
    blockingDialog(): PendingDialog | undefined;
    /** Resolves when a dialog is left open in the current tab (manual mode). */
    nextDialog(): {
        promise: Promise<PendingDialog>;
        cancel: () => void;
    };
    /** Answer an open dialog: the current tab's, else the newest. */
    answerDialog(accept: boolean, text?: string): Promise<PendingDialog>;
    private isCurrentTab;
    private onDialogOpened;
    /** A dialog closed some other way (page navigated, tab closed): forget it. */
    private onDialogClosed;
    private onBiDiPrompt;
    private onCdpDialog;
    /** CDP session id -> target (tab) id. */
    private sessionTarget;
    private targetOfSession;
    private notConnected;
    /**
     * After startup, nothing else notices the browser exiting or its debugging connection
     * dropping. Without this the session kept looking active: every command failed, start
     * refused, and the temp profile stayed in /tmp until stop.
     */
    private watchBrowser;
    /** True while a browser is running or being started. */
    get isActive(): boolean;
    launch(options: LaunchOptions): Promise<void>;
    private doLaunch;
    /**
     * The WebSocket URL a browser prints on stderr once its remote agent listens:
     * Firefox/Zen "WebDriver BiDi listening on ws://127.0.0.1:PORT",
     * Chromium/Brave "DevTools listening on ws://127.0.0.1:PORT/devtools/browser/ID".
     */
    static parseEndpoint(browser: BrowserType, line: string): string | null;
    static isPortOpen(port: number): Promise<boolean>;
    private connectProtocol;
    /** Enable the domains btool uses on the CDP session commands currently go to. */
    private enableCdpSession;
    /** Tab ids (BiDi context ids / CDP target ids) in the order they opened. */
    private tabOrder;
    /** CDP sessions already attached and enabled, by target id. */
    private cdpSessions;
    /** CDP sessions attached with only Page enabled (enough to hear dialogs), by target id. */
    private cdpAttached;
    /** One attach per tab, even when a new tab is followed while it is still being attached. */
    private cdpSessionFor;
    /** BiDi iframe context -> parent context. */
    private frameParent;
    /** The tab (top-level context) a BiDi context belongs to. */
    private topContext;
    /** Switch to popups (tabs opened by a page) as soon as they open. */
    followPopups: boolean;
    private get currentTabId();
    private onTabOpened;
    private onTabClosed;
    /** The open tabs, in the order they opened, numbered from 1. */
    listTabs(): Promise<TabInfo[]>;
    /** Sort ids by when btool saw them open; ones it missed go last. */
    private ordered;
    /** A tab by number (1-based, as listed) or by id (or a unique prefix of one). */
    resolveTab(ref: string | number): Promise<TabInfo>;
    /** Make a tab the one every other command acts on. */
    switchTab(ref: string | number): Promise<TabInfo>;
    /** Open a new tab (and switch to it), optionally loading a URL. */
    newTab(url?: string): Promise<TabInfo>;
    /** Close a tab (default: the current one). Closing the current tab switches to a neighbour. */
    closeTab(ref?: string | number): Promise<{
        closed: string;
        current: TabInfo;
    }>;
    private waitForPort;
    /**
     * Add a scheme only when the URL has none, so about:, data:, file: and chrome: URLs
     * pass through. "host:port" is not a scheme; localhost defaults to http.
     */
    static normalizeUrl(url: string): string;
    navigate(url: string): Promise<void>;
    /**
     * Page.navigate returns once navigation starts, so wait for *this* navigation's load event,
     * like BiDi's wait: 'complete'. Page.loadEventFired carries no loaderId, so a load left over
     * from an earlier navigation could end the wait early; Page.lifecycleEvent can be matched to
     * the loaderId Page.navigate returns. Events may arrive before that reply, so they are buffered.
     */
    private navigateCdp;
    evaluate(expression: string, options?: {
        timeoutMs?: number;
    }): Promise<any>;
    /**
     * Click like a user: scroll the element into view, check that it is what's under the
     * pointer at its center, then send real mouse events (pointerdown/mousedown/mouseup/click).
     * `method: 'js'` uses el.click() instead (the old behaviour; no pointer events).
     */
    click(target: string, waitForMs?: number, options?: ClickOptions): Promise<void>;
    hover(target: string, options?: {
        force?: boolean;
    }): Promise<void>;
    /**
     * Type text with real key events (keydown/keypress/input/keyup per character), into `target`
     * (focused first, caret at the end, or everything selected with `clear`) or, with no target,
     * into whatever has focus. Returns the field's value afterwards when there is a target.
     */
    type(target: string | null, text: string, options?: TypeOptions): Promise<{
        value?: string;
    }>;
    /** Press a key or chord ("Enter", "Escape", "Control+a", "Shift+Tab"), optionally on `target`. */
    press(chord: string, target?: string): Promise<void>;
    /** Choose options of a <select> by value or visible label; several for a multiple select. */
    /**
     * Set the files of an <input type=file> (#41), as choosing them in the file picker would
     * (which automation can't drive): the browser fires input and change. Paths are resolved
     * here, so callers pass absolute ones (the CLI and MCP resolve them in their own cwd).
     */
    upload(target: string, files: string[]): Promise<{
        files: Array<{
            name: string;
            size: number;
        }>;
    }>;
    /** BiDi: find the input again from each iframe of the current tab and set the files there. */
    private setFilesInFrames;
    select(target: string, values: string[]): Promise<{
        selected: string[];
    }>;
    /**
     * Scroll: an element into view (`target`), the page to the top or bottom (`to`), or by a
     * wheel delta (`deltaX`/`deltaY`, real wheel events over `target` or the viewport's center).
     * Returns the window's scroll position afterwards.
     */
    scroll(options: ScrollOptions): Promise<{
        scrollX: number;
        scrollY: number;
    }>;
    /**
     * Scroll `target` into view and return its center in viewport coordinates. Unless `force`,
     * refuses an element that is hidden, has no size, or is covered by another element there
     * (a click would hit the other element). A click on an element's <label> counts as on it.
     */
    private elementPoint;
    /**
     * Focus an element to send keys to. Unlike focusForTyping it accepts read-only fields and any
     * focusable element (Tab, arrows, Ctrl+C there are normal), and leaves the selection alone.
     */
    private focusForKeys;
    /** Focus a field for typing: caret at the end, or everything selected when `clear`. */
    private focusForTyping;
    private dispatchCdp;
    private performBiDi;
    waitForSelector(selector: string, timeoutMs?: number): Promise<void>;
    /**
     * Wait until a condition holds, polling from here rather than inside the page, so the wait
     * survives navigations (a promise inside the page dies with it). Exactly one condition:
     * - selector: an element matches (CSS or btool ID);
     * - gone: no element matches (e.g. a spinner went away);
     * - text: the page's visible text contains this string;
     * - url: the URL contains this string, or matches it as a /regex/flags;
     * - networkIdleMs: no request has been in flight for this many ms.
     */
    waitFor(condition: WaitCondition, timeoutMs?: number, pollMs?: number): Promise<WaitResult>;
    /** "/re/flags" is a regex; anything else matches as a substring. */
    static urlMatcher(pattern: string): (url: string) => boolean;
    private static waitCheckScript;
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
    fill(target: string, value: string): Promise<{
        kind: string;
        value: string | boolean;
    }>;
    /**
     * Number the visible interactive elements (data-btool-id plus a badge) and list them.
     * Reaches into open shadow roots and same-origin iframes; IDs are unique across all of them
     * and work with click/fill/type. `where` says when an element is in an iframe or shadow tree.
     */
    tagElements(options?: {
        badges?: boolean;
    }): Promise<Array<{
        id: number;
        type: string;
        text: string;
        href?: string;
        where?: string;
    }>>;
    /**
     * A compact accessibility tree (see a11y.ts). Interactive elements are numbered first, as by
     * `elements` but without badges, so the tree's IDs work with click/type/fill.
     */
    getA11ySnapshot(): Promise<{
        title: string;
        url: string;
        tree: A11yNode[];
        text: string;
        count: number;
        truncated: boolean;
    }>;
    /** Title, URL and visible text, including the text of same-origin iframes. */
    getSnapshot(): Promise<{
        title: string;
        url: string;
        content: string;
    }>;
    /**
     * Capture a PNG. By default the viewport; `fullPage` captures the whole document, and
     * `selector` (CSS or a btool element ID) just that element's box, scrolled into view.
     */
    captureScreenshot(outputPath?: string, options?: ScreenshotOptions): Promise<{
        path?: string;
        temporary?: boolean;
        base64: string;
        width?: number;
        height?: number;
    }>;
    /** Every cookie in the browser, in btool's own format (see cookies.ts). */
    getCookies(): Promise<StoredCookie[]>;
    /** Written 0600: the file can hold login sessions. */
    saveCookies(filePath: string): Promise<{
        path: string;
        count: number;
    }>;
    /**
     * Load a file saved by either browser (or an older btool). Each cookie that can't be set is
     * reported rather than skipped or half-set through document.cookie (#37).
     */
    loadCookies(filePath: string): Promise<{
        loaded: number;
        failed: CookieLoadFailure[];
    }>;
    getLogs(clear?: boolean, errorsOnly?: boolean): LogEntry[];
    getNetwork(clear?: boolean, failedOnly?: boolean): NetworkEvent[];
    /**
     * SIGTERM the browser's process group and wait for it to exit (SIGKILL after a grace
     * period), so the temp profile isn't deleted while the browser is still writing to it.
     */
    private static terminate;
    close(): Promise<void>;
    /**
     * Save the current page as a PDF (#43). With no path, it goes to the session's temp dir,
     * like a screenshot, and is removed on stop. Brave can only print headless.
     */
    savePdf(outputPath?: string, options?: PdfOptions): Promise<{
        path: string;
        temporary?: boolean;
        bytes: number;
        pages?: number;
    }>;
    private shots;
    /** Cached as a promise, so screenshots taken at the same time share one dir. */
    private shotsDir;
    private closeNow;
}
