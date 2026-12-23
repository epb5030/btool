import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as path from 'node:path';
import { z } from 'zod';
import { DEFAULT_DAEMON_TIMEOUT_MS } from '../daemon/client.js';
import { installShutdownHandlers } from '../engine/lifecycle.js';
import { parseViewport } from '../engine/browser.js';
import { DaemonBackend, InProcessBackend } from './backend.js';
function json(value) {
    return { type: 'text', text: JSON.stringify(value, null, 2) };
}
/** Build the MCP server around a backend. Exported for tests, which use an in-memory transport. */
export function createMcpServer(backend) {
    const server = new McpServer({ name: 'btool', version: '0.1.0' });
    function register(spec) {
        const handler = async (args) => {
            try {
                const { timeoutMs, ...request } = spec.request(args);
                const res = await backend.send(request, timeoutMs ?? DEFAULT_DAEMON_TIMEOUT_MS);
                if (!res.success) {
                    return { content: [json({ action: spec.name, success: false, error: res.error })], isError: true };
                }
                if (res.dialog) {
                    // The action opened a dialog that is left open (dialog mode manual): it can't finish until answered.
                    return { content: [json({ action: spec.name, success: true, dialog: res.dialog, message: `The page opened a ${res.dialog.type} dialog ${JSON.stringify(res.dialog.message)} and is waiting: answer it with browser_dialog (accept or dismiss)` })] };
                }
                const shaped = spec.result ? spec.result(res.data, args) : {};
                if (Array.isArray(shaped))
                    return { content: shaped };
                return { content: [json({ action: spec.name, success: true, ...shaped })] };
            }
            catch (err) {
                return { content: [json({ action: spec.name, success: false, error: err?.message || String(err) })], isError: true };
            }
        };
        server.tool(spec.name, spec.description, spec.shape, handler);
    }
    register({
        name: 'browser_start',
        description: 'Start a browser session (Zen Browser, Firefox, or Brave). The session is shared with the btool CLI.',
        shape: {
            browser: z.enum(['zen', 'firefox', 'brave']).default('zen').describe('Browser target to launch'),
            headless: z.boolean().default(true).describe('Whether to run headless'),
            profile: z.string().optional().describe('Profile name, or path to a profile directory (always cloned, never used in place)'),
            port: z.number().int().min(1).max(65535).optional().describe('Remote debugging port; omit to let the browser pick a free one'),
            restart: z.boolean().optional().default(false).describe('If a browser is already running, close it and start a new one instead of failing'),
            downloadDir: z.string().optional().describe('Folder downloads are saved to (default ~/Downloads/btool; kept after browser_stop)')
        },
        request: ({ browser, headless, profile, port, restart, downloadDir }) => ({
            action: 'start',
            payload: {
                browser, headless, profile, port, restart,
                downloadDir: downloadDir !== undefined ? path.resolve(downloadDir)
                    : process.env.BTOOL_DOWNLOADS ? path.resolve(process.env.BTOOL_DOWNLOADS) : undefined,
                // This MCP server's environment, not the daemon's (which may be older).
                binary: process.env.BTOOL_BINARY || undefined
            }
        }),
        result: (data, { browser }) => ({
            browser,
            port: data?.port,
            restarted: Boolean(data?.restarted),
            message: `${data?.restarted ? 'Restarted' : 'Started'} ${browser} browser session on port ${data?.port}`
        })
    });
    register({
        name: 'browser_navigate',
        description: 'Navigate the active browser to a URL',
        shape: { url: z.string().describe('URL to navigate to') },
        request: ({ url }) => ({ action: 'navigate', payload: { url } }),
        result: (_data, { url }) => ({ url, message: `Navigated to ${url}` })
    });
    register({
        name: 'browser_snapshot',
        description: 'Get the page title, URL and content: its visible text, or with a11y a compact accessibility tree (landmarks, headings, controls with names, states and element IDs to act on), which is smaller and keeps structure',
        shape: {
            a11y: z.boolean().optional().default(false).describe('Return the accessibility tree instead of the visible text')
        },
        request: ({ a11y }) => ({ action: 'snapshot', payload: { a11y } }),
        result: (data, { a11y }) => a11y
            ? [{ type: 'text', text: `${data?.title} — ${data?.url}\n\n${data?.text}` }]
            : { title: data?.title, url: data?.url, content: data?.content }
    });
    register({
        name: 'browser_screenshot',
        description: 'Capture a PNG screenshot (viewport, whole page, or one element) and return it as an image; with path, also save it to that file',
        shape: {
            path: z.string().optional().describe('Save the PNG to this file. Default: no file when inline, else a temp file removed by browser_stop'),
            fullPage: z.boolean().optional().default(false).describe('Capture the whole scrollable page instead of the viewport'),
            selector: z.string().optional().describe('Capture only this element: CSS selector or numeric ID from browser_elements'),
            inline: z.boolean().optional().default(true).describe('Return the image itself; false returns only the saved path (saves tokens)')
        },
        // Paths are resolved here: the shared daemon's cwd is wherever it was first started.
        request: ({ path: file, fullPage, selector, inline }) => ({
            action: 'screenshot',
            payload: { path: file === undefined ? undefined : path.resolve(file), fullPage, selector, includeData: inline }
        }),
        result: (data, { inline }) => {
            const { base64, ...info } = data || {};
            const message = info.path
                ? `Screenshot saved to ${info.path}${info.temporary ? ' (temporary: removed by browser_stop; pass path to keep it)' : ''}`
                : 'Screenshot captured (no file saved; pass path to keep one)';
            const text = json({ action: 'browser_screenshot', success: true, ...info, message });
            return inline && base64 ? [{ type: 'image', data: base64, mimeType: 'image/png' }, text] : [text];
        }
    });
    register({
        name: 'browser_elements',
        description: 'List all interactive elements (links, buttons, inputs) with numeric IDs for easy clicking',
        shape: {},
        request: () => ({ action: 'elements' }),
        result: (data) => ({ elements: data })
    });
    register({
        name: 'browser_click',
        description: 'Click an element (numeric ID from browser_elements, or CSS selector) with real mouse events at its center. Fails if another element covers it, unless force.',
        shape: {
            target: z.string().describe('Numeric element ID from browser_elements or CSS selector'),
            waitForMs: z.number().optional().default(0).describe('Optional milliseconds to wait after click'),
            button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default left)'),
            doubleClick: z.boolean().optional().describe('Double-click'),
            force: z.boolean().optional().describe('Click the element\'s center even if something covers it'),
            method: z.enum(['mouse', 'js']).optional().describe('mouse (default): real pointer events; js: element.click(), for elements a pointer can\'t reach')
        },
        request: ({ target, waitForMs, button, doubleClick, force, method }) => ({
            action: 'click',
            payload: { selector: target, waitForMs, button, clickCount: doubleClick ? 2 : undefined, force, method },
            timeoutMs: DEFAULT_DAEMON_TIMEOUT_MS + (waitForMs ?? 0)
        }),
        result: (_data, { target, waitForMs }) => ({ target, waitForMs, message: `Clicked ${target}` })
    });
    register({
        name: 'browser_route',
        description: 'Block requests, or answer them with a made-up response, by URL pattern (a substring, a glob with *, or /regex/). Routes apply to every tab until removed or browser_stop; the newest matching route wins. Routed requests are marked in browser_get_network.',
        shape: {
            action: z.enum(['block', 'mock', 'list', 'remove']).describe('add a block or mock route, list them, or remove one (by id or pattern) or all'),
            pattern: z.string().optional().describe('block/mock: URL pattern. remove: pattern or id (omit to remove all)'),
            method: z.string().optional().describe('Only this HTTP method'),
            status: z.number().int().min(100).max(599).optional().describe('mock: status (default 200)'),
            body: z.string().optional().describe('mock: response body'),
            contentType: z.string().optional().describe('mock: Content-Type (default: JSON or text, guessed from the body)'),
            headers: z.record(z.string(), z.string()).optional().describe('mock: extra response headers')
        },
        request: ({ action, pattern, method, status, body, contentType, headers }) => {
            if (action === 'list')
                return { action: 'route', payload: { op: 'list' } };
            if (action === 'remove')
                return { action: 'route', payload: { op: 'remove', ref: pattern } };
            if (!pattern)
                throw new Error(`action "${action}" needs a pattern`);
            return { action: 'route', payload: { op: 'add', route: { action, pattern, method, status, body, contentType, headers } } };
        },
        result: (data) => data
    });
    register({
        name: 'browser_upload',
        description: 'Set the files of an <input type=file> (the file picker itself cannot be automated). The page gets input and change events as if the user chose them.',
        shape: {
            target: z.string().describe('CSS selector or numeric ID from browser_elements'),
            files: z.array(z.string()).min(1).describe('Paths of the files; more than one needs a multiple input')
        },
        request: ({ target, files }) => ({ action: 'upload', payload: { selector: target, files: files.map((f) => path.resolve(f)) } }),
        result: (data) => data
    });
    register({
        name: 'browser_pdf',
        description: 'Save the current page as a PDF file and return its path (not the bytes). Brave must be headless.',
        shape: {
            path: z.string().optional().describe('File to write. Default: a temp file removed by browser_stop'),
            format: z.enum(['A4', 'A3', 'A5', 'Letter', 'Legal', 'Tabloid']).optional().default('Letter'),
            landscape: z.boolean().optional().default(false),
            printBackground: z.boolean().optional().default(false).describe('Include background colours and images')
        },
        request: ({ path: file, format, landscape, printBackground }) => ({
            action: 'pdf',
            payload: { path: file === undefined ? undefined : path.resolve(file), format, landscape, printBackground }
        }),
        result: (data) => ({ ...data, message: `PDF saved to ${data?.path}${data?.temporary ? ' (temporary: removed by browser_stop; pass path to keep it)' : ''}` })
    });
    register({
        name: 'browser_viewport',
        description: 'Emulate a screen size for every tab (also ones opened later), or read the current one. preset mobile/tablet also emulate touch and a mobile user agent on Brave; Zen/Firefox emulate size and pixel ratio only. With no arguments, returns what the page sees.',
        shape: {
            preset: z.enum(['mobile', 'tablet', 'desktop', 'reset']).optional().describe('A preset, or reset to the window size'),
            width: z.number().int().min(50).max(10000).optional().describe('CSS pixels (with height)'),
            height: z.number().int().min(50).max(10000).optional(),
            deviceScaleFactor: z.number().gt(0).max(10).optional().describe('Device pixel ratio (default 1, or the preset\'s)'),
            mobile: z.boolean().optional().describe('With width/height: touch, mobile user agent and meta viewport (Brave)')
        },
        request: ({ preset, width, height, deviceScaleFactor, mobile }) => {
            if (preset && (width !== undefined || height !== undefined))
                throw new Error('Give either preset or width and height, not both');
            if ((width === undefined) !== (height === undefined))
                throw new Error('Give both width and height');
            if (preset)
                return { action: 'viewport', payload: { viewport: parseViewport(preset, deviceScaleFactor) ?? null } };
            if (width !== undefined)
                return { action: 'viewport', payload: { viewport: { width, height, deviceScaleFactor: deviceScaleFactor ?? 1, mobile: Boolean(mobile) } } };
            return { action: 'viewport', payload: {} };
        },
        result: (data) => data
    });
    register({
        name: 'browser_dialog',
        description: 'Page dialogs (alert, confirm, prompt, beforeunload). By default they are answered at once (alert/beforeunload accepted, confirm/prompt dismissed) and logged. action "mode" changes that: accept or dismiss every dialog, or manual to leave them open; an open dialog blocks its tab until answered with accept or dismiss.',
        shape: {
            action: z.enum(['list', 'accept', 'dismiss', 'mode']).default('list').describe('list open dialogs, answer the current tab\'s (else the newest), or set the mode'),
            text: z.string().optional().describe('accept: text to enter in a prompt. mode accept: text every prompt gets'),
            mode: z.enum(['default', 'accept', 'dismiss', 'manual']).optional().describe('For action "mode"')
        },
        request: ({ action, text, mode }) => {
            if (action === 'mode' && !mode)
                throw new Error('action "mode" needs mode: default, accept, dismiss or manual');
            return { action: 'dialog', payload: { op: action, text, mode } };
        },
        result: (data) => data
    });
    register({
        name: 'browser_tabs',
        description: 'List tabs (and popups), or switch, open, close tabs. Every other tool acts on the current tab. follow: switch to popups automatically as they open.',
        shape: {
            action: z.enum(['list', 'switch', 'new', 'close', 'follow']).default('list'),
            tab: z.union([z.number().int().min(1), z.string()]).optional().describe('Tab number from the list (1-based) or tab id, for switch and close (default: current tab)'),
            url: z.string().optional().describe('URL to open, for new'),
            follow: z.boolean().optional().describe('For follow: true to switch to popups as they open')
        },
        request: ({ action, tab, url, follow }) => action === 'list'
            ? { action: 'tabs' }
            : { action: 'tab', payload: { op: action, ref: tab, url, follow } },
        result: (data) => data
    });
    register({
        name: 'browser_hover',
        description: 'Move the mouse over an element (shows hover menus and tooltips)',
        shape: {
            target: z.string().describe('Numeric element ID from browser_elements or CSS selector'),
            force: z.boolean().optional().describe('Hover the element\'s center even if something covers it')
        },
        request: ({ target, force }) => ({ action: 'hover', payload: { selector: target, force } }),
        result: (_data, { target }) => ({ target, message: `Hovering over ${target}` })
    });
    register({
        name: 'browser_type',
        description: 'Type text with real keystrokes (keydown/keypress/input/keyup per character). With a target it is focused first (caret at the end, or its content replaced with clear); without one, types into the focused element. Use browser_press for Enter, Tab and shortcuts.',
        shape: {
            text: z.string().describe('Text to type; "\\n" presses Enter'),
            target: z.string().optional().describe('Numeric element ID or CSS selector to type into'),
            clear: z.boolean().optional().describe('Replace the field\'s current content'),
            delayMs: z.number().int().min(0).optional().describe('Pause between keystrokes')
        },
        request: ({ text, target, clear, delayMs }) => ({
            action: 'type',
            payload: { selector: target, text, clear, delayMs },
            timeoutMs: DEFAULT_DAEMON_TIMEOUT_MS + (delayMs ?? 0) * [...text].length
        }),
        result: (data, { target }) => ({ target, value: data?.value, message: `Typed ${data?.typed} characters` })
    });
    register({
        name: 'browser_press',
        description: 'Press a key or chord, e.g. "Enter", "Escape", "Tab", "ArrowDown", "Control+a", "Shift+Tab", "Meta+Enter"',
        shape: {
            key: z.string().describe('Key name or single character, with optional modifiers joined by +'),
            target: z.string().optional().describe('Focus this element (numeric ID or CSS selector) first')
        },
        request: ({ key, target }) => ({ action: 'press', payload: { key, selector: target } }),
        result: (_data, { key }) => ({ key, message: `Pressed ${key}` })
    });
    register({
        name: 'browser_select',
        description: 'Choose option(s) of a <select> by value or visible label',
        shape: {
            target: z.string().describe('Numeric element ID or CSS selector of the <select>'),
            values: z.array(z.string()).min(1).describe('Option values or labels; more than one only for a multiple select')
        },
        request: ({ target, values }) => ({ action: 'select', payload: { selector: target, values } }),
        result: (data, { target }) => ({ target, selected: data?.selected })
    });
    register({
        name: 'browser_scroll',
        description: 'Scroll an element into view (target), the page to the top or bottom (to), or by a wheel delta in pixels (deltaX/deltaY, over target if given)',
        shape: {
            target: z.string().optional().describe('Numeric element ID or CSS selector'),
            to: z.enum(['top', 'bottom']).optional().describe('Jump to the top or bottom of the page'),
            deltaX: z.number().optional().describe('Horizontal wheel delta in pixels'),
            deltaY: z.number().optional().describe('Vertical wheel delta in pixels (positive scrolls down)')
        },
        request: ({ target, to, deltaX, deltaY }) => ({ action: 'scroll', payload: { target, to, deltaX, deltaY } }),
        result: (data) => ({ scrollX: data?.scrollX, scrollY: data?.scrollY })
    });
    register({
        name: 'browser_fill',
        description: 'Set the value of an input, textarea, select, checkbox/radio or contenteditable element, matched by numeric ID (e.g. "2") or CSS selector. Works with React/Vue-controlled fields.',
        shape: {
            target: z.string().describe('Numeric element ID from browser_elements or CSS selector'),
            value: z.string().describe('Text to enter; for a select, the option value or label; for a checkbox or radio, "true" or "false"')
        },
        request: ({ target, value }) => ({ action: 'fill', payload: { selector: target, value } }),
        result: (data, { target }) => ({ target, kind: data?.kind, value: data?.value, message: `Filled ${target}` })
    });
    register({
        name: 'browser_evaluate',
        description: 'Evaluate JavaScript in the active page context',
        shape: { expression: z.string().describe('JavaScript code to evaluate') },
        request: ({ expression }) => ({ action: 'evaluate', payload: { expression } }),
        result: (data) => ({ result: data, message: 'Evaluation complete' })
    });
    register({
        name: 'system_exec',
        description: 'Execute a CLI / shell command. Returns when the shell exits; a background process it starts (cmd &) keeps running, and only output written before the exit is returned.',
        shape: {
            command: z.string().describe('Shell command to execute'),
            cwd: z.string().optional().describe('Working directory for the command (defaults to the MCP server\'s working directory)'),
            timeoutMs: z.number().optional().describe('Kill the command after this many milliseconds (exit code 124)')
        },
        // Without a timeout the command may run as long as it likes, so the round trip has none either.
        request: ({ command, cwd, timeoutMs }) => ({
            action: 'exec',
            payload: { command, cwd: cwd ?? process.cwd(), timeoutMs },
            timeoutMs: timeoutMs ? timeoutMs + DEFAULT_DAEMON_TIMEOUT_MS : 0
        }),
        result: (data) => ({
            exitCode: data?.exitCode,
            timedOut: data?.timedOut ?? false,
            truncated: data?.truncated ?? false,
            stdout: data?.stdout,
            stderr: data?.stderr
        })
    });
    register({
        name: 'browser_get_logs',
        description: 'Get recent console messages, uncaught exceptions (type "exception") and browser messages (type "browser")',
        shape: {
            clear: z.boolean().default(false).describe('Whether to clear logs after fetching'),
            errorsOnly: z.boolean().optional().default(false).describe('Only errors and uncaught exceptions')
        },
        // Filtered in the daemon, so clear removes only what is returned.
        request: ({ clear, errorsOnly }) => ({ action: 'logs', payload: { clear, errorsOnly } }),
        result: (data) => {
            const logs = Array.isArray(data) ? data : [];
            return { logs, count: logs.length };
        }
    });
    register({
        name: 'browser_get_network',
        description: 'Get recent network requests: method, URL, state (pending/complete/failed), status, error and duration',
        shape: {
            clear: z.boolean().default(false).describe('Whether to clear finished requests after fetching'),
            failedOnly: z.boolean().optional().default(false).describe('Only failed requests and HTTP 4xx/5xx responses')
        },
        request: ({ clear, failedOnly }) => ({ action: 'network', payload: { clear, failedOnly } }),
        result: (data) => {
            const events = Array.isArray(data) ? data : [];
            return { events, count: events.length };
        }
    });
    register({
        name: 'browser_cookies_get',
        description: 'List the cookies of the active browser session',
        shape: {},
        request: () => ({ action: 'cookies-get' }),
        result: (data) => ({ cookies: data, count: Array.isArray(data) ? data.length : 0 })
    });
    register({
        name: 'browser_cookies_save',
        description: 'Save the session\'s cookies to a JSON file (they may include login sessions: keep the file private)',
        shape: { path: z.string().describe('File to write, e.g. cookies.json') },
        request: ({ path: file }) => ({ action: 'cookies-save', payload: { path: path.resolve(file) } }),
        result: (data) => ({ path: data?.path, count: data?.count, message: `Saved ${data?.count} cookies to ${data?.path}` })
    });
    register({
        name: 'browser_cookies_load',
        description: 'Load cookies from a JSON file written by browser_cookies_save (or `btool cookies save`), from either browser. Cookies that could not be set are listed in failed',
        shape: { path: z.string().describe('File to read') },
        request: ({ path: file }) => ({ action: 'cookies-load', payload: { path: path.resolve(file) } }),
        result: (data) => ({ loaded: data?.loaded, failed: data?.failed ?? [], message: `Loaded ${data?.loaded} cookies${data?.failed?.length ? `; ${data.failed.length} could not be set` : ''}` })
    });
    server.tool('browser_status', 'Show whether a browser session is running, which browser, and whether it is shared with the CLI daemon', {}, async () => {
        try {
            // Don't spawn a daemon just to report that nothing is running.
            if (!(await backend.isUp())) {
                return { content: [json({ action: 'browser_status', success: true, mode: backend.mode, daemon: 'not running', activeBrowser: null })] };
            }
            const res = await backend.send({ action: 'status' });
            if (!res.success)
                return { content: [json({ action: 'browser_status', success: false, error: res.error })], isError: true };
            return { content: [json({ action: 'browser_status', success: true, mode: backend.mode, ...res.data })] };
        }
        catch (err) {
            return { content: [json({ action: 'browser_status', success: false, error: err?.message || String(err) })], isError: true };
        }
    });
    register({
        name: 'browser_stop',
        description: 'Close the active browser session (in shared mode this also stops the btool daemon)',
        shape: {},
        request: () => ({ action: 'stop' }),
        result: () => ({ message: 'Browser session closed' })
    });
    register({
        name: 'browser_wait_for',
        description: 'Wait for one condition: an element appears (selector), disappears (gone), text appears, the URL matches, the network goes idle, or a download finishes (download: returns its saved path). Survives navigations.',
        shape: {
            selector: z.string().optional().describe('Wait until an element matches this CSS selector or element ID'),
            gone: z.string().optional().describe('Wait until no element matches this CSS selector or element ID (e.g. a spinner)'),
            text: z.string().optional().describe('Wait until the page\'s visible text contains this'),
            url: z.string().optional().describe('Wait until the URL contains this, or matches it as /regex/flags'),
            networkIdleMs: z.number().int().min(0).optional().describe('Wait until no request has been in flight for this many ms'),
            download: z.boolean().optional().describe('Wait until a download finishes (one that finished since the last such wait counts) and return its path, name and size'),
            timeoutMs: z.number().optional().default(30000).describe('Maximum time to wait in milliseconds')
        },
        request: ({ selector, gone, text, url, networkIdleMs, download, timeoutMs }) => ({
            action: 'wait-for',
            payload: { selector, gone, text, url, networkIdleMs, download, timeout: timeoutMs },
            timeoutMs: (timeoutMs ?? 30000) + 30000
        }),
        result: (data, args) => data?.download ? { ...data.download, message: `Downloaded ${data.download.path}` } : ({
            condition: data?.condition,
            waitedMs: data?.waitedMs,
            ...(data?.url ? { url: data.url } : {}),
            message: args.selector !== undefined ? `Element found: ${args.selector}` : `Condition met: ${data?.condition}`
        })
    });
    return server;
}
export async function runMCPServer(options = {}) {
    const standalone = options.standalone ?? /^(1|true|yes)$/i.test(process.env.BTOOL_MCP_STANDALONE || '');
    const backend = standalone ? new InProcessBackend() : new DaemonBackend();
    const server = createMcpServer(backend);
    // Standalone, the browser runs detached and outlives this process unless we close it; shared,
    // a daemon we spawned is stopped. An MCP client disconnects by closing our stdin; also cover
    // signals and crashes.
    const { shutdown } = installShutdownHandlers({ cleanup: () => backend.close(), watchStdin: true });
    const transport = new StdioServerTransport();
    server.server.onclose = () => void shutdown('MCP connection closed');
    await server.connect(transport);
}
