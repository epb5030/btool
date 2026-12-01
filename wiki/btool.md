# btool - Cross-browser Automation Tool

**btool** is a cross-browser automation **CLI + MCP server** for **Zen Browser, Firefox, and Brave** (non-Chromium-first), with built-in shell command execution. Built in one Antigravity session on 2026-11-05.

## Key Features

- **Cross-browser**: Zen Browser (WebDriver BiDi), Firefox (WebDriver BiDi), Brave (CDP)
- **CLI + MCP**: Run commands directly or expose as an MCP server (`btool --mcp`)
- **Session persistence**: Daemon (`~/.btool.sock`) keeps browser sessions alive
- **Sandboxed profiles**: Always clone profiles to avoid locking user's live profile
- **CLI commands**: `start`, `navigate`, `snapshot`, `screenshot`, `elements`, `click`, `fill`, `exec`, `status`, `stop`
- **MCP tools**: `browser_*`, `system_exec`, `system_exec`

## Design Decisions

1. **Runtime**: Modern, lightweight, max flexibility → TypeScript on Node (Bun-compatible), native `WebSocket`, no Playwright/Puppeteer/Selenium.
2. **Protocols**: Custom minimal WebSocket clients — **WebDriver BiDi** for Zen/Firefox, **CDP** for Brave.
3. **Interfaces**: CLI binary + MCP server (`btool --mcp`, stdio) for AI agents.
4. **Profiles**: Default = isolated temporary profile; flag to use existing user profile (later changed to *always clone*, see bug fix below).

## Architecture (~1.6k lines of TS in `src/`)

| File | Role |
|---|---|
| `src/index.ts` | Entry: routes to CLI or MCP mode |
| `src/cli/index.ts` (350) | Arg parsing + commands; `start` spawns daemon detached (`process.execPath bin/btool.js __daemon__`) |
| `src/daemon/server.ts` (155) / `client.ts` (43) | Persistent session daemon on Unix socket `~/.btool.sock`, newline-delimited JSON requests |
| `src/engine/browser.ts` (470) | `BrowserEngine`: finds binary, launches, waits for port, connects BiDi or CDP, implements actions, cleans up ephemeral profile on stop |
| `src/engine/profile.ts` (139) | `ProfileManager`: resolves named profile from `profiles.ini` or creates ephemeral temp profile, then clones |
| `src/engine/shell.ts` (29) | `ShellRunner.run()` = `child_process.exec`, 10 MB buffer |
| `src/protocols/bidi/client.ts` (101) | Minimal WebDriver BiDi client |
| `src/protocols/cdp/client.ts` (111) | Minimal CDP client |

## Launch Details

- Binary search order — zen: `/usr/bin/zen-browser`, `/usr/bin/zen`, `zen-browser`, `zen`, `/opt/zen-browser/zen`; firefox: `/usr/bin/firefox`, `firefox`; brave: `/usr/bin/brave-browser`, `/usr/bin/brave`, `brave-browser`, `brave`, `/opt/brave.com/brave/brave-browser`.
- Firefox/Zen args: `[--headless] --profile <dir> --remote-debugging-port <port> --remote-allow-origins '*' --remote-allow-hosts '*'`.
- Brave args: `[--headless=new] --user-data-dir=<dir> --remote-debugging-port=<port>`.
- Default port **9222**; waits up to 15 s for the port.

## CLI Commands

`start [--browser zen|firefox|brave] [--headless|--headful] [--profile <name|path>]`, `navigate <url>`, `snapshot` (title, URL, page text), `screenshot [-o path]`, `elements`/`tags` (numbered interactive elements, Vimium-style), `click <n|selector>`, `fill <selector> <value>`, `eval <js>`, `cookies` (save/load JSON), `logs` (console), `network` (requests), `exec <shell cmd>`, `status`, `stop`, `--mcp`.

## MCP Tools

`browser_start, browser_navigate, browser_snapshot, browser_screenshot, browser_elements, browser_click, browser_fill, browser_evaluate, system_exec, browser_get_logs, browser_get_network, browser_stop`.

## Build History

- Outline → user narrowed targets to Zen/Brave/Firefox → Q&A on decisions.
- Verified locally that Firefox/Zen expose **WebDriver BiDi** on `--remote-debugging-port` (headless; harmless `RenderCompositorSWGL` GFX warning). Brave was not found on PATH at build time.
- Scaffolded, built, smoke-tested on Zen and Firefox (navigate/snapshot/eval/exec/stop). Fixed early bug where `snapshot` printed `undefined` for title/URL.
- User ran manual Zen test, then asked to implement next features in order: **screenshots, element tagging + numeric click, profile attach, cookie save/load, console/network event streaming** — all implemented and verified.
- Created public GitHub repo and pushed.
- Tested on Firefox with real user profile (named profile from `profiles.ini`, read bookmarks from `places.sqlite` — **no `bookmarks` command; that was done ad hoc**).
- **Bug**: desktop Firefox would not launch. Cause: daemon launched Firefox directly on user's real profile dir, locking it. Stale lock files were manually removed.
- **Fix (commit 9f0f591)**: profiles are now **always cloned** into `mkdtemp(/tmp/btool-<browser>-cloned-*)` — copies `cookies.sqlite(+wal)`, `places.sqlite`, `favicons.sqlite`, `key4.db`, `logins.json`, `cert9.db`, `prefs.js`, and `storage/` — so live profile is never opened.

## Known Gaps / Things to Check

- Clone only happens for named/path profiles; ephemeral and cloned dirs are deleted on `stop` only. A crashed daemon leaves `/tmp/btool-*` dirs and a stale `~/.btool.sock`.
- Leaving the daemon running keeps a headless browser alive; always `btool stop`.
- `--remote-allow-origins '*'` / `--remote-allow-hosts '*'` are permissive (port bound to 127.0.0.1, but any local process/page could connect).
- `exec` / MCP `system_exec` run arbitrary shell commands with user's privileges — no allowlist.
- Cloned profiles copy credentials (`logins.json`, `key4.db`) into `/tmp`.
- Brave path is least tested (binary not installed during build); Brave profile resolution uses hard-coded base dir instead of `profiles.ini`.
- Default port 9222 → only one session at a time.
- No test suite; verification was manual smoke tests. `dist/` is committed.
- Not documented in `~/CLAUDE.md`'s project table; `~/src/btool` is the only remaining project in `~/src` after `~/ai` consolidation.