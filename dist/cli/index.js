import * as fs from 'node:fs';
import * as path from 'node:path';
import { DaemonClient, DEFAULT_DAEMON_TIMEOUT_MS, rotateLogIfLarge } from '../daemon/client.js';
import { DaemonServer, describeDialog } from '../daemon/server.js';
import { parseViewport } from '../engine/browser.js';
import { contentTypeForFile } from '../engine/routes.js';
import { logPath, socketPath } from '../daemon/paths.js';
import { installShutdownHandlers } from '../engine/lifecycle.js';
/** A timestamped line on stderr, which the spawned daemon sends to its log file. */
function daemonLog(msg) {
    process.stderr.write(`${new Date().toISOString()} ${msg}\n`);
    // The daemon's stderr is the log file: keep it from growing without limit while it runs.
    rotateLogIfLarge(logPath());
}
/** The flags that take a value, per command (only these are parsed as flags there). */
const VALUE_FLAGS = {
    start: ['--browser', '--profile', '--port', '--viewport', '--downloads', '--binary'],
    viewport: ['--scale'],
    pdf: ['-o', '--output', '--format'],
    block: ['--method'],
    mock: ['--status', '--body', '--body-file', '--content-type', '--header', '--method'],
    screenshot: ['-o', '--output', '--selector', '-s'],
    click: ['--wait-for', '-w'],
    type: ['--delay'],
    press: ['--on'],
    wait: ['--timeout', '-t', '--text', '--url', '--gone']
    // not exec: its options come before the command, so a trailing -t is the command's own flag
};
/**
 * The value flag left without a value at the end of the line, if any. Only the command's own
 * flags count, so text that looks like a flag (type '#q' -t) is still text.
 */
export function flagMissingValue(args) {
    // Own keys only: `btool toString x` must reach "Unknown command", not Object.prototype.toString.
    const flags = Object.prototype.hasOwnProperty.call(VALUE_FLAGS, args[0]) ? VALUE_FLAGS[args[0]] : undefined;
    const last = args[args.length - 1];
    return flags && args.length > 1 && flags.includes(last) ? last : undefined;
}
export async function handleCLI(args) {
    const command = args[0];
    const missing = flagMissingValue(args);
    if (missing) {
        console.error(`✗ ${missing} needs a value`);
        process.exit(1);
    }
    if (!command || command === '--help' || command === '-h') {
        printHelp();
        return;
    }
    // Internal daemon runner
    if (command === '__daemon__') {
        const server = new DaemonServer({ log: daemonLog });
        // Close the browser on SIGTERM/SIGINT/SIGHUP or a crash. No stdin watch: the daemon's stdin is /dev/null.
        installShutdownHandlers({ cleanup: () => server.cleanup(), log: daemonLog });
        await server.start();
        return;
    }
    switch (command) {
        case 'start': {
            let browser = 'zen';
            let headless = true;
            let profile;
            let port; // default: the browser picks a free port
            let restart = false;
            let viewport;
            // Like BTOOL_BINARY: the client's environment, not that of a daemon from an earlier start.
            let downloadDir = process.env.BTOOL_DOWNLOADS ? path.resolve(process.env.BTOOL_DOWNLOADS) : undefined;
            // Sent with the request: a daemon that was already running has an older environment.
            let binary = process.env.BTOOL_BINARY || undefined;
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '--browser' && args[i + 1]) {
                    browser = args[++i];
                    if (!BROWSERS.includes(browser)) {
                        console.error(`✗ Error: unknown browser '${browser}'. Use one of: ${BROWSERS.join(', ')}`);
                        process.exit(1);
                    }
                }
                else if (args[i] === '--headful') {
                    headless = false;
                }
                else if (args[i] === '--headless') {
                    headless = true;
                }
                else if (args[i] === '--profile' && args[i + 1]) {
                    profile = args[++i];
                }
                else if (args[i] === '--port' && args[i + 1]) {
                    port = parsePort(args[++i]);
                }
                else if (args[i] === '--restart') {
                    restart = true;
                }
                else if (args[i] === '--binary' && args[i + 1]) {
                    binary = args[++i];
                    if (binary.includes('/'))
                        binary = path.resolve(binary);
                }
                else if (args[i] === '--downloads' && args[i + 1]) {
                    downloadDir = path.resolve(args[++i]);
                }
                else if (args[i] === '--viewport' && args[i + 1]) {
                    try {
                        viewport = parseViewport(args[++i]);
                    }
                    catch (err) {
                        usage('start', err.message);
                    }
                }
            }
            try {
                // Spawns the daemon if needed, recovering from a stale socket left by a crashed one.
                await DaemonClient.ensureRunning({ log: (msg) => console.log(msg) });
            }
            catch (err) {
                console.error(`✗ Error: ${err.message}`);
                process.exit(1);
            }
            const res = await send({
                action: 'start',
                payload: { browser, headless, profile, port, restart, viewport, downloadDir, binary }
            });
            if (res.success) {
                console.log(`✓ ${res.data?.restarted ? 'Restarted' : 'Started'} session with ${browser} (headless: ${headless}, debugging port: ${res.data?.port})`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'navigate': {
            const url = args[1];
            if (!url) {
                console.error('Usage: btool navigate <url>');
                process.exit(1);
            }
            const res = await send({ action: 'navigate', payload: { url } });
            if (res.success) {
                console.log(`✓ Navigated to ${url}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'snapshot': {
            const a11y = args.includes('--a11y');
            const json = args.includes('--json');
            const res = await send({ action: 'snapshot', payload: { a11y, json } });
            if (res.success) {
                if (json) {
                    console.log(JSON.stringify(res.data, null, 2));
                }
                else {
                    const { title, url } = res.data;
                    console.log(`=== ${title} ===`);
                    console.log(`URL: ${url}\n`);
                    console.log(a11y ? res.data.text : res.data.content);
                }
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'screenshot': {
            let targetPath;
            let fullPage = false;
            let selector;
            for (let i = 1; i < args.length; i++) {
                if ((args[i] === '-o' || args[i] === '--output') && args[i + 1]) {
                    targetPath = args[++i];
                }
                else if (args[i] === '--full-page' || args[i] === '-f') {
                    fullPage = true;
                }
                else if ((args[i] === '--selector' || args[i] === '-s') && args[i + 1]) {
                    selector = args[++i];
                }
                else if (!args[i].startsWith('-')) {
                    targetPath = args[i];
                }
            }
            const res = await send({ action: 'screenshot', payload: { path: targetPath === undefined ? undefined : path.resolve(targetPath), fullPage, selector } });
            if (res.success) {
                const size = res.data.width ? ` (${res.data.width}x${res.data.height})` : '';
                console.log(`✓ Screenshot saved: ${res.data.path}${size}${res.data.temporary ? ' (temporary: removed by btool stop; use -o to keep it)' : ''}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'elements':
        case 'tags': {
            const res = await send({ action: 'elements' });
            if (res.success) {
                const items = res.data;
                if (items.length === 0) {
                    console.log('No visible interactive elements found.');
                }
                else {
                    console.log(`=== Interactive Elements (${items.length}) ===`);
                    for (const item of items) {
                        const extra = (item.href ? ` -> ${item.href}` : '') + (item.where ? ` (in ${item.where})` : '');
                        console.log(`[${item.id}] <${item.type}> "${item.text}"${extra}`);
                    }
                }
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'cookies': {
            const sub = args[1] || 'get';
            if (sub === 'get') {
                const res = await send({ action: 'cookies-get' });
                if (res.success) {
                    console.log(JSON.stringify(res.data, null, 2));
                }
                else {
                    console.error(`✗ Error: ${res.error}`);
                    process.exit(1);
                }
            }
            else if (sub === 'save') {
                const targetPath = args[2] || 'cookies.json';
                const res = await send({ action: 'cookies-save', payload: { path: path.resolve(targetPath) } });
                if (res.success) {
                    console.log(`✓ Saved ${res.data.count} cookies to: ${res.data.path} (keep it private: it can hold logins)`);
                }
                else {
                    console.error(`✗ Error: ${res.error}`);
                    process.exit(1);
                }
            }
            else if (sub === 'load') {
                const sourcePath = args[2];
                if (!sourcePath) {
                    console.error('Usage: btool cookies load <path>');
                    process.exit(1);
                }
                const res = await send({ action: 'cookies-load', payload: { path: path.resolve(sourcePath) } });
                if (res.success) {
                    const failed = res.data.failed ?? [];
                    console.log(`${failed.length ? '⚠' : '✓'} Loaded ${res.data.loaded} cookies.${failed.length ? ` ${failed.length} could not be set:` : ''}`);
                    for (const f of failed)
                        console.log(`  ${f.name}${f.domain ? ` (${f.domain})` : ''}: ${f.error}`);
                    if (failed.length)
                        process.exit(1);
                }
                else {
                    console.error(`✗ Error: ${res.error}`);
                    process.exit(1);
                }
            }
            else {
                console.error(`Unknown cookies subcommand: ${sub}. Use get, save, or load.`);
                process.exit(1);
            }
            break;
        }
        case 'logs': {
            const clear = args.includes('--clear');
            const errorsOnly = args.includes('--errors');
            const res = await send({ action: 'logs', payload: { clear, errorsOnly } });
            if (res.success) {
                let logs = res.data;
                if (logs.length === 0) {
                    console.log(errorsOnly ? 'No errors recorded.' : 'No console logs recorded.');
                }
                else {
                    for (const log of logs) {
                        const time = new Date(log.timestamp).toISOString().split('T')[1].replace('Z', '');
                        const kind = log.type && log.type !== 'console' ? ` (${log.type})` : '';
                        console.log(`[${time}] [${log.level.toUpperCase()}]${kind} ${log.text}`);
                    }
                }
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'network': {
            const clear = args.includes('--clear');
            const failedOnly = args.includes('--failed');
            const res = await send({ action: 'network', payload: { clear, failedOnly } });
            if (res.success) {
                let events = res.data;
                if (events.length === 0) {
                    console.log(failedOnly ? 'No failed requests recorded.' : 'No network events recorded.');
                }
                else {
                    for (const ev of events)
                        console.log(formatNetworkEvent(ev));
                }
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'click': {
            let selector;
            let waitForMs = 0;
            const opts = {};
            for (let i = 1; i < args.length; i++) {
                const a = args[i];
                if ((a === '--wait-for' || a === '-w') && args[i + 1])
                    waitForMs = parseMs(args[++i], '--wait-for');
                else if (a === '--js')
                    opts.method = 'js';
                else if (a === '--double')
                    opts.clickCount = 2;
                else if (a === '--right')
                    opts.button = 'right';
                else if (a === '--middle')
                    opts.button = 'middle';
                else if (a === '--force')
                    opts.force = true;
                else if (selector === undefined)
                    selector = a;
                else
                    usage('click', `unexpected argument '${a}'`);
            }
            if (!selector)
                usage('click');
            // The daemon answers only after the post-click wait, so give the request that long on top.
            const res = await send({ action: 'click', payload: { selector, waitForMs, ...opts } }, DEFAULT_DAEMON_TIMEOUT_MS + waitForMs);
            report(res, () => `✓ Clicked element: ${selector}`);
            break;
        }
        case 'block':
        case 'mock': {
            const rest = args.slice(1);
            const patterns = [];
            const spec = { action: command };
            const headers = {};
            for (let i = 0; i < rest.length; i++) {
                const a = rest[i];
                if (a === '--method')
                    spec.method = rest[++i];
                else if (command === 'mock' && a === '--status') {
                    spec.status = Number(rest[++i]);
                    if (!Number.isInteger(spec.status))
                        usage('mock', `bad --status '${rest[i] ?? ''}'`);
                }
                else if (command === 'mock' && a === '--body')
                    spec.body = rest[++i];
                else if (command === 'mock' && a === '--body-file') {
                    const file = path.resolve(rest[++i] ?? '');
                    let bytes;
                    try {
                        bytes = fs.readFileSync(file);
                    }
                    catch (err) {
                        usage('mock', `can't read --body-file: ${err.message}`);
                    }
                    spec.bodyBase64 = bytes.toString('base64');
                    spec.contentType ??= contentTypeForFile(file);
                }
                else if (command === 'mock' && a === '--content-type')
                    spec.contentType = rest[++i];
                else if (command === 'mock' && a === '--header') {
                    const h = rest[++i] ?? '';
                    const at = h.indexOf(':');
                    if (at <= 0)
                        usage('mock', `bad --header '${h}': use 'Name: value'`);
                    headers[h.slice(0, at).trim()] = h.slice(at + 1).trim();
                }
                else if (a.startsWith('--'))
                    usage(command, `unknown option '${a}'`);
                else
                    patterns.push(a);
            }
            if (patterns.length === 0 || (command === 'mock' && patterns.length > 1))
                usage(command);
            if (Object.keys(headers).length)
                spec.headers = headers;
            const added = [];
            for (const pattern of patterns) {
                const res = await send({ action: 'route', payload: { op: 'add', route: { ...spec, pattern } } });
                if (!res.success)
                    report(res, () => '');
                added.push(res.data.added);
            }
            console.log(added.map((r) => `✓ Route ${r.id}: ${describeRoute(r)}`).join('\n'));
            break;
        }
        case 'routes': {
            const res = await send({ action: 'route', payload: { op: 'list' } });
            report(res, () => res.data.routes.length ? formatRoutes(res.data.routes) : 'No routes: every request goes through.');
            break;
        }
        case 'unroute': {
            const ref = args[1] === '--all' ? undefined : args[1];
            if (args[1] === undefined)
                usage('unroute');
            const res = await send({ action: 'route', payload: { op: 'remove', ref } });
            if (res.success && res.data.removed === 0 && ref !== undefined) {
                console.error(`✗ Error: no route ${/^\d+$/.test(ref) ? ref : `with pattern ${JSON.stringify(ref)}`}${res.data.routes.length ? `. Routes:\n${formatRoutes(res.data.routes)}` : ' (there are none)'}`);
                process.exit(1);
            }
            report(res, () => `✓ Removed ${res.data.removed} route${res.data.removed === 1 ? '' : 's'}${res.data.routes.length ? `; still active:\n${formatRoutes(res.data.routes)}` : ''}`);
            break;
        }
        case 'upload': {
            const [target, ...files] = args.slice(1);
            if (!target || files.length === 0)
                usage('upload');
            const res = await send({ action: 'upload', payload: { selector: target, files: files.map((f) => path.resolve(f)) } });
            report(res, () => `✓ Set ${res.data.files.length} file${res.data.files.length === 1 ? '' : 's'} on ${target}: ${res.data.files.map((f) => `${f.name} (${f.size} bytes)`).join(', ')}`);
            break;
        }
        case 'pdf': {
            let target;
            let format;
            let landscape = false;
            let printBackground = false;
            for (let i = 1; i < args.length; i++) {
                const a = args[i];
                if (a === '-o' || a === '--output')
                    target = args[++i];
                else if (a === '--format')
                    format = args[++i];
                else if (a === '--landscape')
                    landscape = true;
                else if (a === '--background')
                    printBackground = true;
                else if (!target && !a.startsWith('-'))
                    target = a;
                else
                    usage('pdf', `unknown option '${a}'`);
            }
            const res = await send({ action: 'pdf', payload: { path: target === undefined ? undefined : path.resolve(target), format, landscape, printBackground } });
            report(res, () => {
                const d = res.data;
                const kb = `${Math.max(1, Math.round(d.bytes / 1024))} KB`;
                return `✓ PDF saved: ${d.path} (${d.pages ? `${d.pages} page${d.pages === 1 ? '' : 's'}, ` : ''}${kb})${d.temporary ? ' (temporary: removed by btool stop; use -o to keep it)' : ''}`;
            });
            break;
        }
        case 'viewport': {
            const rest = args.slice(1);
            let scale;
            const at = rest.indexOf('--scale');
            if (at >= 0) {
                scale = Number(rest[at + 1]);
                if (!(scale > 0 && scale <= 10))
                    usage('viewport', `bad --scale '${rest[at + 1] ?? ''}': use a number above 0, up to 10`);
                rest.splice(at, 2);
            }
            if (rest.length > 1)
                usage('viewport');
            let payload = {};
            if (rest[0]) {
                try {
                    payload = { viewport: parseViewport(rest[0], scale) ?? null };
                }
                catch (err) {
                    usage('viewport', err.message);
                }
            }
            const res = await send({ action: 'viewport', payload });
            report(res, () => {
                const { setting, page, mobileEmulated } = res.data;
                const now = `${page.width}x${page.height} at ${page.deviceScaleFactor}x${page.touch ? ', touch' : ''}`;
                if (!('viewport' in payload))
                    return `Viewport: ${setting ? `${setting.width}x${setting.height} @${setting.deviceScaleFactor}x${setting.mobile ? ' mobile' : ''}` : 'not set (the window size)'}; the page sees ${now}`;
                if (!setting)
                    return `✓ Viewport reset; the page sees ${now}`;
                let note = setting.mobile && !mobileEmulated ? '\n  (Zen/Firefox: size and pixel ratio only; no touch or mobile user agent)' : '';
                if (setting.mobile && mobileEmulated && page.width !== setting.width)
                    note += `\n  (the page has no <meta name=viewport>, so it lays out ${page.width}px wide, as on a phone)`;
                return `✓ Viewport ${setting.width}x${setting.height} @${setting.deviceScaleFactor}x${setting.mobile ? ' mobile' : ''}; the page sees ${now}${note}`;
            });
            break;
        }
        case 'dialog': {
            const sub = args[1] ?? 'list';
            let payload;
            if (sub === 'accept')
                payload = { op: 'accept', text: args[2] };
            else if (sub === 'dismiss')
                payload = { op: 'dismiss' };
            else if (sub === 'list')
                payload = { op: 'list' };
            else if (sub === 'auto' && ['default', 'accept', 'dismiss', 'off'].includes(args[2])) {
                payload = { op: 'mode', mode: args[2] === 'off' ? 'manual' : args[2], text: args[3] };
            }
            else
                usage('dialog');
            const res = await send({ action: 'dialog', payload: payload });
            report(res, () => {
                const d = res.data;
                if (d.answered)
                    return `✓ ${d.accepted ? 'Accepted' : 'Dismissed'} the ${describeDialog(d.answered)}${d.pending.length ? `\nStill open:\n${formatDialogs(d.pending)}` : ''}`;
                const mode = d.mode === 'manual' ? 'off (dialogs stay open until answered)' : d.mode === 'default' ? 'default (alert/beforeunload accepted, confirm/prompt dismissed)' : `${d.mode} (every dialog${d.promptText !== undefined ? `; prompts get ${JSON.stringify(d.promptText)}` : ''})`;
                return `Dialogs answered automatically: ${mode}${d.pending.length ? `\nOpen:\n${formatDialogs(d.pending)}` : '\nNo dialog is open.'}`;
            });
            break;
        }
        case 'tabs': {
            const res = await send({ action: 'tabs' });
            report(res, () => formatTabs(res.data.tabs) + (res.data.followPopups ? '\n(following popups)' : ''));
            break;
        }
        case 'tab': {
            const sub = args[1];
            let payload;
            if (sub === 'new')
                payload = { op: 'new', url: args[2] };
            else if (sub === 'close')
                payload = { op: 'close', ref: args[2] };
            else if (sub === 'follow' && (args[2] === 'on' || args[2] === 'off'))
                payload = { op: 'follow', follow: args[2] === 'on' };
            else if (sub && sub !== 'follow')
                payload = { op: 'switch', ref: sub };
            else
                usage('tab');
            const res = await send({ action: 'tab', payload: payload });
            report(res, () => {
                if (payload.op === 'follow')
                    return `✓ ${res.data.followPopups ? 'Following' : 'Not following'} popups`;
                const cur = res.data.current;
                const prefix = payload.op === 'close' ? `✓ Closed tab; now on` : payload.op === 'new' ? '✓ Opened' : '✓ Switched to';
                return `${prefix} tab ${cur.index}: ${cur.title || '(untitled)'} — ${cur.url}`;
            });
            break;
        }
        case 'hover': {
            const selector = args[1];
            if (!selector)
                usage('hover');
            const res = await send({ action: 'hover', payload: { selector, force: args.includes('--force') } });
            report(res, () => `✓ Hovering over ${selector}`);
            break;
        }
        case 'type': {
            const positional = [];
            let clear = false;
            let delayMs;
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '--clear')
                    clear = true;
                else if (args[i] === '--delay' && args[i + 1])
                    delayMs = parseMs(args[++i], '--delay');
                else
                    positional.push(args[i]);
            }
            // `type <text>` types into whatever has focus; `type <selector> <text>` focuses it first.
            if (positional.length < 1 || positional.length > 2)
                usage('type');
            const [selector, text] = positional.length === 2 ? positional : [undefined, positional[0]];
            const res = await send({ action: 'type', payload: { selector, text, clear, delayMs } }, DEFAULT_DAEMON_TIMEOUT_MS + (delayMs ?? 0) * [...text].length);
            report(res, () => `✓ Typed ${[...text].length} characters${selector ? ` into ${selector}` : ''}` +
                (res.data?.value !== undefined ? ` (value: ${JSON.stringify(res.data.value)})` : ''));
            break;
        }
        case 'press': {
            let key;
            let selector;
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '--on' && args[i + 1])
                    selector = args[++i];
                else if (key === undefined)
                    key = args[i];
                else
                    usage('press', `unexpected argument '${args[i]}'`);
            }
            if (!key)
                usage('press');
            const res = await send({ action: 'press', payload: { key, selector } });
            report(res, () => `✓ Pressed ${key}${selector ? ` on ${selector}` : ''}`);
            break;
        }
        case 'select': {
            const selector = args[1];
            const values = args.slice(2);
            if (!selector || values.length === 0)
                usage('select');
            const res = await send({ action: 'select', payload: { selector, values } });
            report(res, () => `✓ Selected ${res.data.selected.map((v) => JSON.stringify(v)).join(', ')} in ${selector}`);
            break;
        }
        case 'scroll': {
            const rest = args.slice(1);
            let payload;
            if (rest.length === 1 && (rest[0] === 'top' || rest[0] === 'bottom')) {
                payload = { to: rest[0] };
            }
            else if (rest.length === 2 && rest.every((v) => /^-?\d+$/.test(v))) {
                payload = { deltaX: Number(rest[0]), deltaY: Number(rest[1]) };
            }
            else if (rest.length === 1) {
                payload = { target: rest[0] };
            }
            else {
                usage('scroll');
            }
            const res = await send({ action: 'scroll', payload: payload });
            report(res, () => `✓ Scrolled (page at x=${res.data.scrollX}, y=${res.data.scrollY})`);
            break;
        }
        case 'wait': {
            let timeoutMs = 30000;
            const cond = {};
            for (let i = 1; i < args.length; i++) {
                const a = args[i];
                if ((a === '--timeout' || a === '-t') && args[i + 1]) {
                    timeoutMs = parseMs(args[++i], '--timeout');
                }
                else if (a === '--text' && args[i + 1] !== undefined) {
                    cond.text = args[++i];
                }
                else if (a === '--url' && args[i + 1] !== undefined) {
                    cond.url = args[++i];
                }
                else if (a === '--gone' && args[i + 1] !== undefined) {
                    cond.gone = args[++i];
                }
                else if (a === '--download') {
                    cond.download = 1;
                }
                else if (a === '--network-idle') {
                    // Optional value: idle period in ms (default 500).
                    cond.networkIdleMs = args[i + 1] !== undefined && /^\d+$/.test(args[i + 1]) ? parseMs(args[++i], '--network-idle') : 500;
                }
                else if (!a.startsWith('-') && cond.selector === undefined) {
                    cond.selector = a;
                }
                else {
                    console.error(`✗ Error: unexpected argument '${a}'`);
                    process.exit(1);
                }
            }
            if (Object.keys(cond).length !== 1) {
                console.error('Usage: btool wait <selector|id> | --text <text> | --url <substring|/regex/> | --gone <selector|id> | --network-idle [ms] | --download  [--timeout <ms>]');
                process.exit(1);
            }
            const res = await send({ action: 'wait-for', payload: { ...cond, timeout: timeoutMs } }, timeoutMs + 30000);
            if (res.success && cond.download) {
                const d = res.data.download;
                console.log(`✓ Downloaded ${d.path} (${d.bytes ?? '?'} bytes, after ${d.waitedMs}ms)${d.url ? `\n  from ${d.url}` : ''}`);
            }
            else if (res.success) {
                const what = cond.selector !== undefined ? `Element found: ${cond.selector}`
                    : cond.gone !== undefined ? `Element gone: ${cond.gone}`
                        : cond.text !== undefined ? `Text found: ${JSON.stringify(cond.text)}`
                            : cond.url !== undefined ? `URL matched: ${res.data?.url}`
                                : `Network idle for ${cond.networkIdleMs}ms`;
                console.log(`✓ ${what} (after ${res.data?.waitedMs}ms)`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'fill': {
            const selector = args[1];
            const value = args[2];
            if (!selector || value === undefined) {
                console.error('Usage: btool fill <selector> <value>');
                process.exit(1);
            }
            const res = await send({ action: 'fill', payload: { selector, value } });
            if (res.success) {
                const kind = res.data?.kind ? ` (${res.data.kind})` : '';
                console.log(`✓ Filled ${selector}${kind}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'eval': {
            const expression = args.slice(1).join(' ');
            if (!expression) {
                console.error('Usage: btool eval <expression>');
                process.exit(1);
            }
            const res = await send({ action: 'evaluate', payload: { expression } });
            if (res.success) {
                console.log(typeof res.data === 'object' ? JSON.stringify(res.data, null, 2) : res.data);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'exec': {
            // Options are only recognised before the command, so the command's own flags pass through.
            // Use `--` to end options explicitly.
            let timeoutMs;
            let cwd = process.cwd(); // run where the user is, not where the daemon was started
            let i = 1;
            for (; i < args.length; i++) {
                if ((args[i] === '--timeout' || args[i] === '-t' || args[i] === '--cwd') && args[i + 1] === undefined) {
                    console.error(`✗ ${args[i]} needs a value`);
                    process.exit(1);
                }
                if (args[i] === '--timeout' || args[i] === '-t') {
                    timeoutMs = parseMs(args[++i], '--timeout');
                }
                else if (args[i] === '--cwd') {
                    cwd = path.resolve(args[++i]);
                }
                else if (args[i] === '--') {
                    i++;
                    break;
                }
                else {
                    break;
                }
            }
            const commandStr = args.slice(i).join(' ');
            if (!commandStr) {
                console.error('Usage: btool exec [--timeout <ms>] [--cwd <dir>] [--] <command>');
                process.exit(1);
            }
            const res = await send({ action: 'exec', payload: { command: commandStr, cwd, timeoutMs } }, timeoutMs ? timeoutMs + DEFAULT_DAEMON_TIMEOUT_MS : 0);
            if (res.success) {
                if (res.data.stdout)
                    console.log(res.data.stdout);
                if (res.data.stderr)
                    console.error(res.data.stderr);
                process.exit(res.data.exitCode);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'status': {
            const state = await DaemonClient.probe();
            if (state !== 'running') {
                console.log(describeNotRunning(state));
                if (state === 'unresponsive')
                    process.exit(1);
                return;
            }
            const res = await send({ action: 'status' });
            if (res.success) {
                console.log(`Active browser: ${res.data.activeBrowser || 'None'}${res.data.port ? ` (debugging port ${res.data.port})` : ''}`);
                if (!res.data.activeBrowser && res.data.lost)
                    console.log(`Last session ended: ${res.data.lost}`);
                if (res.data.dialogs?.length)
                    console.log(`Open dialogs:\n${formatDialogs(res.data.dialogs)}`);
                if (res.data.downloadDir)
                    console.log(`Downloads: ${res.data.downloadDir}${res.data.downloads ? ` (${res.data.downloads} this session)` : ''}`);
                if (res.data.pid)
                    console.log(`Daemon: pid ${res.data.pid}, socket ${res.data.socket}`);
                console.log(`Log: ${logPath()}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'stop': {
            const state = await DaemonClient.probe();
            if (state !== 'running') {
                console.log(describeNotRunning(state));
                if (state === 'unresponsive')
                    process.exit(1);
                return;
            }
            const res = await send({ action: 'stop' });
            if (res.success) {
                console.log('✓ Stopped session and browser.');
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        default:
            console.error(`Unknown command: ${command}`);
            printHelp();
            process.exit(1);
    }
}
const BROWSERS = ['zen', 'firefox', 'brave'];
export function formatTabs(tabs) {
    return tabs.map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}${t.opener ? '  (popup)' : ''}`).join('\n');
}
const USAGE = {
    block: 'btool block <url-pattern>... [--method GET]   (pattern: substring, glob with *, or /regex/)',
    mock: 'btool mock <url-pattern> [--status 200] [--body <text> | --body-file <file>] [--content-type <type>] [--header "Name: value"]... [--method GET]',
    unroute: 'btool unroute <id|pattern> | --all',
    upload: 'btool upload <selector|id> <file>...',
    pdf: 'btool pdf [-o <path>] [--format A4|Letter|Legal|A3|A5|Tabloid] [--landscape] [--background]',
    viewport: 'btool viewport [WIDTHxHEIGHT | mobile | tablet | desktop | reset] [--scale <n>]',
    start: 'btool start [--browser zen|firefox|brave] [--headless|--headful] [--profile <name|path>] [--port <n>] [--viewport WxH|mobile|tablet|desktop] [--downloads <dir>] [--binary <path>] [--restart]',
    dialog: 'btool dialog [list] | accept [text] | dismiss | auto default|accept|dismiss|off [prompt text]',
    tab: 'btool tab <n|id> | tab new [url] | tab close [n|id] | tab follow on|off',
    click: 'btool click <selector|id> [--wait-for <ms>] [--double] [--right|--middle] [--force] [--js]',
    hover: 'btool hover <selector|id> [--force]',
    type: 'btool type [<selector|id>] <text> [--clear] [--delay <ms>]',
    press: 'btool press <key|chord> [--on <selector|id>]   e.g. Enter, Escape, Control+a, Shift+Tab',
    select: 'btool select <selector|id> <value|label> [more values for a multiple select]',
    scroll: 'btool scroll <selector|id> | top | bottom | <deltaX> <deltaY>'
};
function usage(command, problem) {
    if (problem)
        console.error(`✗ Error: ${problem}`);
    console.error(`Usage: ${USAGE[command]}`);
    process.exit(1);
}
/**
 * Every CLI request goes through here. A command that opened a dialog left open (dialog mode
 * manual) returns before its own result: say so and stop, instead of printing a result it
 * doesn't have.
 */
async function send(request, timeoutMs) {
    const res = await DaemonClient.send(request, timeoutMs);
    if (res.success && res.dialog) {
        console.log(`⚠ The page opened a ${describeDialog(res.dialog)}${res.dialog.defaultPrompt ? ` (default ${JSON.stringify(res.dialog.defaultPrompt)})` : ''} and is waiting for an answer.`);
        console.log('  Answer it with: btool dialog accept [text] | btool dialog dismiss');
        process.exit(0);
    }
    return res;
}
export function describeRoute(r) {
    const what = r.action === 'block' ? 'block' : `mock with ${r.status ?? 200}`;
    return `${what} ${r.method ? `${r.method} ` : ''}${r.pattern}${r.hits ? ` (${r.hits} request${r.hits === 1 ? '' : 's'} so far)` : ''}`;
}
export function formatRoutes(routes) {
    return routes.map((r) => `  [${r.id}] ${describeRoute(r)}`).join('\n');
}
export function formatDialogs(pending) {
    return pending.map((d) => `${d.current ? '*' : ' '} ${describeDialog(d)}${d.defaultPrompt ? ` (default ${JSON.stringify(d.defaultPrompt)})` : ''}${d.current ? '' : ' (another tab)'}`).join('\n');
}
function report(res, ok) {
    if (res.success) {
        console.log(ok());
    }
    else {
        console.error(`✗ Error: ${res.error}`);
        process.exit(1);
    }
}
export function formatNetworkEvent(ev) {
    const tag = ev.state === 'failed'
        ? `[FAILED ${ev.error ?? ''}]`.replace(' ]', ']')
        : ev.state === 'pending' || ev.status === undefined
            ? '[PENDING]'
            : `[${ev.status}]`;
    const time = ev.durationMs !== undefined && ev.state !== 'pending' ? ` (${ev.durationMs}ms)` : '';
    return `${tag} ${ev.method} ${ev.url}${time}${ev.route ? ` [${ev.route}]` : ''}`;
}
/** For status/stop when no daemon answers; removes a stale socket so the next start is clean. */
function describeNotRunning(state) {
    const socket = socketPath();
    if (state === 'unresponsive') {
        return `✗ Something holds ${socket} but does not answer. See ${logPath()}.`;
    }
    if (state === 'stale') {
        try {
            fs.unlinkSync(socket);
        }
        catch {
            // already gone
        }
        return `No btool daemon running (removed a stale socket left by one that exited; its log: ${logPath()}).`;
    }
    return 'No btool daemon running.';
}
function parsePort(value) {
    const n = Number(value);
    if (!/^\d+$/.test(value) || n < 1 || n > 65535) {
        console.error(`✗ Error: --port expects a number from 1 to 65535, got '${value}'`);
        process.exit(1);
    }
    return n;
}
function parseMs(value, flag) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || !/^\d+$/.test(value)) {
        console.error(`✗ Error: ${flag} expects a whole number of milliseconds, got '${value}'`);
        process.exit(1);
    }
    return n;
}
function printHelp() {
    console.log(`
btool - Cross-browser CLI & MCP Automation Tool
Targeting Zen Browser, Firefox, and Brave with CLI Execution

USAGE:
  btool start [--browser zen|firefox|brave] [--headless|--headful] [--profile <name|path>] [--port <number>]
              [--viewport WxH|mobile|tablet|desktop] [--downloads <dir>] [--binary <path>] [--restart]
  btool navigate <url>
  btool snapshot [--a11y] [--json]
  btool elements
  btool screenshot [-o <path>] [--full-page | --selector <selector|id>]
  btool cookies [get | save <path> | load <path>]
  btool logs [--errors] [--clear]
  btool network [--failed] [--clear]
  btool click <selector|id> [--wait-for <ms>] [--double] [--right|--middle] [--force] [--js]
  btool tabs
  btool viewport [WIDTHxHEIGHT | mobile | tablet | desktop | reset] [--scale <n>]
  btool upload <selector|id> <file>...
  btool block <url-pattern>... [--method <m>]
  btool mock <url-pattern> [--status <n>] [--body <text> | --body-file <file>] [--content-type <t>]
             [--header "Name: value"]... [--method <m>]
  btool routes | unroute <id|pattern> | unroute --all
  btool pdf [-o <path>] [--format A4|Letter|...] [--landscape] [--background]
  btool dialog [list] | accept [text] | dismiss | auto default|accept|dismiss|off [prompt text]
  btool tab <n|id> | tab new [url] | tab close [n|id] | tab follow on|off
  btool hover <selector|id> [--force]
  btool type [<selector|id>] <text> [--clear] [--delay <ms>]
  btool press <key|chord> [--on <selector|id>]
  btool select <selector|id> <value|label>...
  btool scroll <selector|id> | top | bottom | <deltaX> <deltaY>
  btool wait <selector|id> | --text <text> | --url <substring|/regex/> | --gone <selector|id>
             | --network-idle [ms] | --download   [--timeout <ms>]
  btool fill <selector|id> <value>
  btool eval <expression>
  btool exec [--timeout <ms>] [--cwd <dir>] [--] <command>
  btool status
  btool stop
  btool --mcp [--standalone]

MCP:
  btool --mcp runs an MCP server on stdio. Its tools use the same daemon as the CLI (spawned if
  needed), so both drive one browser session. A daemon the MCP server spawned is stopped when it
  exits. --standalone (or BTOOL_MCP_STANDALONE=1) runs a private browser inside the MCP process.

ENVIRONMENT:
  BTOOL_SWEEP_DIRS   Extra directories (separated like PATH) to clean of stale btool-* dirs on start
  BTOOL_BINARY       Browser executable to launch, e.g. Firefox for zen or Chromium for brave
                     (same as start --binary)
  BTOOL_DOWNLOADS    Default download folder (default ~/Downloads/btool; start --downloads)
  BTOOL_SOCKET       Daemon socket (default ~/.btool.sock; created 0600)
  BTOOL_LOG          Daemon log file (default $XDG_STATE_HOME/btool/daemon.log, else
                     ~/.local/state/btool/daemon.log)

EXAMPLES:
  btool start --browser zen
  btool start --browser zen --port 9223      (default: a free port the browser picks)
  btool navigate https://example.com
  btool snapshot
  btool eval "document.title"
  btool exec "curl -s https://httpbin.org/ip"
  btool exec --timeout 5000 -- make test
  btool click "button.submit" --wait-for 2000
  btool type "#search" "running shoes" && btool press Enter
  btool press Control+a --on "#editor"
  btool select "#country" "New Zealand"
  btool scroll 0 800
  btool wait "[data-btool-id=\"1\"]" --timeout 10000
  btool wait --text "Welcome back"
  btool wait --url "/dashboard/"
  btool wait --gone .spinner
  btool wait --network-idle 1000
  btool stop
`);
}
