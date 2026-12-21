import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DaemonClient, DEFAULT_DAEMON_TIMEOUT_MS } from '../daemon/client.js';
import { DaemonServer } from '../daemon/server.js';
import { ProfileManager } from '../engine/profile.js';
import { installShutdownHandlers } from '../engine/lifecycle.js';
export async function handleCLI(args) {
    const command = args[0];
    if (!command || command === '--help' || command === '-h') {
        printHelp();
        return;
    }
    // Internal daemon runner
    if (command === '__daemon__') {
        const server = new DaemonServer();
        // Close the browser on SIGTERM/SIGINT/SIGHUP or a crash. No stdin watch: the daemon's stdin is /dev/null.
        installShutdownHandlers({ cleanup: () => server.cleanup() });
        await server.start();
        return;
    }
    switch (command) {
        case 'start': {
            let browser = 'zen';
            let headless = true;
            let profile;
            let port = 9222;
            let restart = false;
            for (let i = 1; i < args.length; i++) {
                if (args[i] === '--browser' && args[i + 1]) {
                    browser = args[++i];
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
                    port = parseInt(args[++i], 10);
                }
                else if (args[i] === '--restart') {
                    restart = true;
                }
            }
            if (!DaemonClient.isRunning()) {
                // A live daemon may still be using an old profile.
                await sweepTmpDir();
                // Spawn background daemon process
                const binPath = process.argv[1];
                const child = spawn(process.execPath, [binPath, '__daemon__'], {
                    detached: true,
                    stdio: 'ignore'
                });
                child.unref();
                // Wait for daemon socket
                let retries = 20;
                while (retries-- > 0 && !DaemonClient.isRunning()) {
                    await new Promise((r) => setTimeout(r, 100));
                }
            }
            const res = await DaemonClient.send({
                action: 'start',
                payload: { browser, headless, profile, port, restart }
            });
            if (res.success) {
                console.log(`✓ ${res.data?.restarted ? 'Restarted' : 'Started'} session with ${browser} (headless: ${headless})`);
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
            const res = await DaemonClient.send({ action: 'navigate', payload: { url } });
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
            const res = await DaemonClient.send({ action: 'snapshot' });
            if (res.success) {
                const { title, url, content } = res.data;
                console.log(`=== ${title} ===`);
                console.log(`URL: ${url}\n`);
                console.log(content);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'screenshot': {
            let targetPath;
            for (let i = 1; i < args.length; i++) {
                if ((args[i] === '-o' || args[i] === '--output') && args[i + 1]) {
                    targetPath = args[++i];
                }
                else if (!args[i].startsWith('-')) {
                    targetPath = args[i];
                }
            }
            const res = await DaemonClient.send({ action: 'screenshot', payload: { path: targetPath } });
            if (res.success) {
                console.log(`✓ Screenshot saved: ${res.data.path}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'elements':
        case 'tags': {
            const res = await DaemonClient.send({ action: 'elements' });
            if (res.success) {
                const items = res.data;
                if (items.length === 0) {
                    console.log('No visible interactive elements found.');
                }
                else {
                    console.log(`=== Interactive Elements (${items.length}) ===`);
                    for (const item of items) {
                        const extra = item.href ? ` -> ${item.href}` : '';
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
                const res = await DaemonClient.send({ action: 'cookies-get' });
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
                const res = await DaemonClient.send({ action: 'cookies-save', payload: { path: targetPath } });
                if (res.success) {
                    console.log(`✓ Cookies saved to: ${res.data.path}`);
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
                const res = await DaemonClient.send({ action: 'cookies-load', payload: { path: sourcePath } });
                if (res.success) {
                    console.log(`✓ Loaded ${res.data.loaded} cookies.`);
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
            const res = await DaemonClient.send({ action: 'logs', payload: { clear } });
            if (res.success) {
                const logs = res.data;
                if (logs.length === 0) {
                    console.log('No console logs recorded.');
                }
                else {
                    for (const log of logs) {
                        const time = new Date(log.timestamp).toISOString().split('T')[1].replace('Z', '');
                        console.log(`[${time}] [${log.level.toUpperCase()}] ${log.text}`);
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
            const res = await DaemonClient.send({ action: 'network', payload: { clear } });
            if (res.success) {
                const events = res.data;
                if (events.length === 0) {
                    console.log('No network events recorded.');
                }
                else {
                    for (const ev of events) {
                        const statusStr = ev.status ? `[${ev.status}]` : '[PENDING]';
                        console.log(`${statusStr} ${ev.method} ${ev.url}`);
                    }
                }
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'click': {
            const selector = args[1];
            let waitForMs = 0;
            for (let i = 2; i < args.length; i++) {
                if ((args[i] === '--wait-for' || args[i] === '-w') && args[i + 1]) {
                    waitForMs = parseMs(args[++i], '--wait-for');
                }
            }
            if (!selector) {
                console.error('Usage: btool click <selector> [--wait-for <ms>]');
                process.exit(1);
            }
            // The daemon answers only after the post-click wait, so give the request that long on top.
            const res = await DaemonClient.send({ action: 'click', payload: { selector, waitForMs } }, DEFAULT_DAEMON_TIMEOUT_MS + waitForMs);
            if (res.success) {
                console.log(`✓ Clicked element: ${selector}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
                process.exit(1);
            }
            break;
        }
        case 'wait': {
            const selector = args[1];
            let timeoutMs = 30000;
            for (let i = 2; i < args.length; i++) {
                if ((args[i] === '--timeout' || args[i] === '-t') && args[i + 1]) {
                    timeoutMs = parseInt(args[++i], 10);
                }
            }
            if (!selector) {
                console.error('Usage: btool wait <selector> [--timeout <ms>]');
                process.exit(1);
            }
            const res = await DaemonClient.send({ action: 'wait-for', payload: { selector, timeout: timeoutMs } }, timeoutMs + 30000);
            if (res.success) {
                console.log(`✓ Element found: ${selector}`);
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
            const res = await DaemonClient.send({ action: 'fill', payload: { selector, value } });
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
            const res = await DaemonClient.send({ action: 'evaluate', payload: { expression } });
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
                if ((args[i] === '--timeout' || args[i] === '-t') && args[i + 1]) {
                    timeoutMs = parseMs(args[++i], '--timeout');
                }
                else if (args[i] === '--cwd' && args[i + 1]) {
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
            const res = await DaemonClient.send({ action: 'exec', payload: { command: commandStr, cwd, timeoutMs } }, timeoutMs ? timeoutMs + DEFAULT_DAEMON_TIMEOUT_MS : 0);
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
            if (!DaemonClient.isRunning()) {
                console.log('No btool daemon running.');
                return;
            }
            const res = await DaemonClient.send({ action: 'status' });
            if (res.success) {
                console.log(`Active browser: ${res.data.activeBrowser || 'None'}`);
            }
            else {
                console.error(`✗ Error: ${res.error}`);
            }
            break;
        }
        case 'stop': {
            if (!DaemonClient.isRunning()) {
                console.log('Daemon is not running.');
                return;
            }
            const res = await DaemonClient.send({ action: 'stop' });
            if (res.success) {
                console.log('✓ Stopped session and browser.');
            }
            else {
                console.error(`✗ Error: ${res.error}`);
            }
            break;
        }
        default:
            console.error(`Unknown command: ${command}`);
            printHelp();
            process.exit(1);
    }
}
function parseMs(value, flag) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || !/^\d+$/.test(value)) {
        console.error(`✗ Error: ${flag} expects a whole number of milliseconds, got '${value}'`);
        process.exit(1);
    }
    return n;
}
async function sweepTmpDir() {
    const tmpDirs = new Set([tmpdir(), '/tmp', '/home/buchhalt/.hermes/cache/scratch'].map((dir) => path.resolve(dir)));
    for (const dir of tmpDirs) {
        let entries;
        try {
            entries = await fs.readdir(dir);
        }
        catch {
            // Missing or inaccessible scan roots are nonfatal.
            continue;
        }
        for (const entry of entries) {
            if (!entry.startsWith('btool-'))
                continue;
            const fullPath = path.join(dir, entry);
            try {
                const stats = await fs.stat(fullPath);
                if (stats.isDirectory() && Date.now() - stats.mtimeMs > 86400000) {
                    if (await ProfileManager.hasLiveOwner(fullPath))
                        continue;
                    await fs.rm(fullPath, { recursive: true });
                    console.log(`🧹 Removed stale daemon directory: ${fullPath}`);
                }
            }
            catch {
                // One entry may disappear or be inaccessible; keep scanning.
            }
        }
    }
}
function printHelp() {
    console.log(`
btool - Cross-browser CLI & MCP Automation Tool
Targeting Zen Browser, Firefox, and Brave with CLI Execution

USAGE:
  btool start [--browser zen|firefox|brave] [--headless|--headful] [--profile <name|path>] [--port <number>] [--restart]
  btool navigate <url>
  btool snapshot
  btool elements
  btool screenshot [-o <path>]
  btool cookies [get | save <path> | load <path>]
  btool logs [--clear]
  btool network [--clear]
  btool click <selector|id> [--wait-for <ms>]
  btool wait <selector|id> [--timeout <ms>]
  btool fill <selector|id> <value>
  btool eval <expression>
  btool exec [--timeout <ms>] [--cwd <dir>] [--] <command>
  btool status
  btool stop
  btool --mcp

EXAMPLES:
  btool start --browser zen
  btool start --browser zen --port 9223
  btool navigate https://example.com
  btool snapshot
  btool eval "document.title"
  btool exec "curl -s https://httpbin.org/ip"
  btool exec --timeout 5000 -- make test
  btool click "button.submit" --wait-for 2000
  btool wait "[data-btool-id=\"1\"]" --timeout 10000
  btool stop
`);
}
