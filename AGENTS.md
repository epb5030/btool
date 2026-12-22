# btool — agent notes

Cross-browser automation CLI + MCP server: **WebDriver BiDi** for Zen Browser / Firefox, **CDP** for Brave, plus integrated shell execution. Public GitHub repo `epb5030/btool` — not the homelab Forgejo, so commits carry `epb5030` and the Forgejo agent rules don't apply here.

Full build history, architecture table, design decisions and known gaps: [docs/handoff-2026-11-05.md](docs/handoff-2026-11-05.md).

## Build

- TypeScript → `dist/` via `tsc`; `npm run build`.
- **`dist/` is committed.** Rebuild before committing a source change or the checked-in JavaScript ships stale. Verify with `find src -newer dist -type f`, or per-file: `[ src/x.ts -nt dist/x.js ]`.
- `~/.local/bin/btool` is a symlink to `bin/btool.js`, so the CLI always runs the committed build.

## Rules that exist because they bit us

- **Never point btool at a live profile directory.** `ProfileManager.prepareProfile` (`src/engine/profile.ts`) always clones into `mkdtemp /tmp/btool-<browser>-cloned-*`. That fix (commit `9f0f591`) exists because an earlier build launched Firefox directly on the real profile, held the lock, and stopped the user's desktop Firefox from starting.
- **Always `btool stop`.** A live daemon keeps a headless browser plus `~/.btool.sock`; a crashed one leaves both behind along with `/tmp/btool-*` dirs.
- Cloned profiles copy `logins.json` and `key4.db` into `/tmp` — don't commit a cloned profile or leave credentials lying around.
- `exec` and MCP `system_exec` run arbitrary shell commands with the user's privileges; there is no allowlist, so treat them as trusted input only.

## State (as of the 2026-11-30 check)

- Unit tests: `npm run build && npm test` (they import the built `dist/`), and `npm run typecheck` for `src/` plus the tests; CI runs all three. They need no browser. Browser behaviour is still checked by the manual smoke tests in the handoff's *Verification* section; keep those green too.
- Brave CDP is the least-tested path (binary not installed on this machine).
- The browser picks a free debugging port by default (an explicit `--port` that's taken is refused), so sessions on different `BTOOL_SOCKET`s can run side by side.
- Real input, tabs, iframes/shadow DOM and the a11y snapshot were checked live on Chromium only; run the BiDi paths on a real Zen/Firefox before relying on them.
- Daemon log: `~/.local/state/btool/daemon.log` (or `BTOOL_LOG`) — look there first when `start` fails.
