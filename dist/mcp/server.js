import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { BrowserEngine } from '../engine/browser.js';
import { ShellRunner } from '../engine/shell.js';
import { installShutdownHandlers } from '../engine/lifecycle.js';
export async function runMCPServer() {
    const server = new McpServer({
        name: 'btool',
        version: '0.1.0'
    });
    const engine = new BrowserEngine();
    // The browser runs detached, so it outlives this process unless we close it. An MCP client
    // disconnects by closing our stdin; also cover signals and crashes.
    const { shutdown } = installShutdownHandlers({ cleanup: () => engine.close(), watchStdin: true });
    server.tool('browser_start', 'Start a browser session (Zen Browser, Firefox, or Brave)', {
        browser: z.enum(['zen', 'firefox', 'brave']).default('zen').describe('Browser target to launch'),
        headless: z.boolean().default(true).describe('Whether to run headless'),
        profile: z.string().optional().describe('Path to specific browser profile directory'),
        port: z.number().optional().default(9222).describe('Remote debugging port'),
        restart: z.boolean().optional().default(false).describe('If a browser is already running, close it and start a new one instead of failing')
    }, async ({ browser, headless, profile, port, restart }) => {
        try {
            const restarted = restart && engine.isActive;
            await engine.launch({ browser: browser, headless, profile, port, restart });
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_start', success: true, browser, port, restarted, message: `${restarted ? 'Restarted' : 'Started'} ${browser} browser session on port ${port}` }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_start', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_navigate', 'Navigate the active browser to a URL', {
        url: z.string().describe('URL to navigate to')
    }, async ({ url }) => {
        try {
            await engine.navigate(url);
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_navigate', success: true, url, message: `Navigated to ${url}` }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_navigate', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_snapshot', 'Get current page title, URL, and visible text content', {}, async () => {
        try {
            const snap = await engine.getSnapshot();
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({ action: 'browser_snapshot', success: true, title: snap.title, url: snap.url, content: snap.content }, null, 2)
                    }
                ]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_snapshot', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_screenshot', 'Capture a screenshot of the active browser viewport and save to file', {
        path: z.string().optional().describe('Target output path for the PNG file')
    }, async ({ path }) => {
        try {
            const res = await engine.captureScreenshot(path);
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_screenshot', success: true, path: res.path, base64: res.base64, message: `Screenshot captured and saved to: ${res.path}` }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_screenshot', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_elements', 'List all interactive elements (links, buttons, inputs) with numeric IDs for easy clicking', {}, async () => {
        try {
            const items = await engine.tagElements();
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_elements', success: true, elements: items }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_elements', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_click', 'Click an element matching numeric ID (e.g. "1") or CSS selector', {
        target: z.string().describe('Numeric element ID from browser_elements or CSS selector'),
        waitForMs: z.number().optional().default(0).describe('Optional milliseconds to wait after click')
    }, async ({ target, waitForMs }) => {
        try {
            await engine.click(target, waitForMs);
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_click', success: true, target, waitForMs, message: `Clicked ${target}` }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_click', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_fill', 'Set the value of an input, textarea, select, checkbox/radio or contenteditable element, matched by numeric ID (e.g. "2") or CSS selector. Works with React/Vue-controlled fields.', {
        target: z.string().describe('Numeric element ID from browser_elements or CSS selector'),
        value: z.string().describe('Text to enter; for a select, the option value or label; for a checkbox or radio, "true" or "false"')
    }, async ({ target, value }) => {
        try {
            const result = await engine.fill(target, value);
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_fill', success: true, target, kind: result.kind, value: result.value, message: `Filled ${target}` }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_fill', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_evaluate', 'Evaluate JavaScript in the active page context', {
        expression: z.string().describe('JavaScript code to evaluate')
    }, async ({ expression }) => {
        try {
            const result = await engine.evaluate(expression);
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({ action: 'browser_evaluate', success: true, result, message: 'Evaluation complete' }, null, 2)
                    }
                ]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_evaluate', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('system_exec', 'Execute a CLI / shell command', {
        command: z.string().describe('Shell command to execute'),
        cwd: z.string().optional().describe('Working directory for the command (defaults to the MCP server\'s working directory)'),
        timeoutMs: z.number().optional().describe('Kill the command after this many milliseconds (exit code 124)')
    }, async ({ command, cwd, timeoutMs }) => {
        try {
            const res = await ShellRunner.run(command, { cwd, timeoutMs });
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({ action: 'system_exec', success: true, exitCode: res.exitCode, timedOut: res.timedOut ?? false, truncated: res.truncated ?? false, stdout: res.stdout, stderr: res.stderr }, null, 2)
                    }
                ]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'system_exec', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_get_logs', 'Get recent console logs and errors from the browser', {
        clear: z.boolean().default(false).describe('Whether to clear logs after fetching')
    }, async ({ clear }) => {
        const logs = engine.getLogs(clear);
        return {
            content: [{ type: 'text', text: JSON.stringify({ action: 'browser_get_logs', success: true, logs, count: logs.length }, null, 2) }]
        };
    });
    server.tool('browser_get_network', 'Get recent network requests and HTTP responses from the browser', {
        clear: z.boolean().default(false).describe('Whether to clear network events after fetching')
    }, async ({ clear }) => {
        const events = engine.getNetwork(clear);
        return {
            content: [{ type: 'text', text: JSON.stringify({ action: 'browser_get_network', success: true, events, count: events.length }, null, 2) }]
        };
    });
    server.tool('browser_stop', 'Close the active browser session', {}, async () => {
        try {
            await engine.close();
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_stop', success: true, message: 'Browser session closed' }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_stop', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    server.tool('browser_wait_for', 'Wait for an element matching a CSS selector to appear in the DOM', {
        selector: z.string().describe('CSS selector to wait for'),
        timeoutMs: z.number().optional().default(30000).describe('Maximum time to wait in milliseconds')
    }, async ({ selector, timeoutMs }) => {
        try {
            await engine.waitForSelector(selector, timeoutMs);
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_wait_for', success: true, selector, timeoutMs, message: `Element found: ${selector}` }, null, 2) }]
            };
        }
        catch (err) {
            return {
                content: [{ type: 'text', text: JSON.stringify({ action: 'browser_wait_for', success: false, error: err.message }, null, 2) }],
                isError: true
            };
        }
    });
    const transport = new StdioServerTransport();
    server.server.onclose = () => void shutdown('MCP connection closed');
    await server.connect(transport);
}
