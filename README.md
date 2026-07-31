# browse-tool

Pi extension that adds browser automation tools powered by `puppeteer-core` and a headless Chrome browser.

## Tools

### `browse`
Input:
- `url`
- `sessionId` - optional; reuse to keep working in the same isolated tab
- `sessionName` - optional; friendly name shown by the browser sessions panel (`/browser-sessions-toggle`)
- `sessionTimeoutMs` - optional; idle timeout for this browser session, `0` keeps it until Pi exits

Returns JSON with:
- `sessionId`
- `sessionName` when provided
- `snapshotId`
- `url` - final URL after redirects/navigation
- `title`
- `status`
- `metaDescription` when available
- `sessionTimeoutMs`
- `text` - rendered page text, not HTML
- `actionableElements` - records for fields, buttons, and links; secure-filled fields may include `valueRedacted: true`
- truncation metadata when text or actionable elements are trimmed

### `browser_action`
Input:
- `sessionId`
- `snapshotId` - required when executing actions against the latest live snapshot
- `inspectSnapshotId` - optional; inspect a stored snapshot result without executing actions
- `sessionTimeoutMs` - optional override for the session idle timeout
- `responseMode` - optional; `minimal` (default), `delta`, or `full`
- `actions` - required in execute mode; action objects use:
  - `value` for `fill`/`select`
  - `secretName` for `secure_fill`
  - optional `elementId` for `screenshot`

Supported action types:
- `click`
- `fill`
- `secure_fill` - password inputs only; resolves a macOS Keychain generic password by service name
- `select`
- `check`
- `uncheck`
- `submit`
- `screenshot` - captures a full-page PNG and returns a local file path

`browser_action` supports two modes:
- execute mode: pass `snapshotId` and `actions`
- inspect mode: pass `inspectSnapshotId` and no `actions`

Execute mode stores the resulting snapshot in a small per-session history (up to 5 snapshots).
Minimal responses return compact action results by default; inspect mode can later return richer detail for a stored `snapshotId`.
If the actionable element structure changes during a multi-action call, the tool stops early and returns:
- `stop: "changed"`
- `next: "per_action"`

`secure_fill` details:
- only works on password inputs
- uses `security find-generic-password -w -s <secretName>` on macOS
- asks for confirmation before the value is injected into the page
- if lookup fails, Pi prompts locally to retry the Keychain service name or enter a one-time value
- resolved values are redacted from snapshots, inspect results, and saved truncated text output

`screenshot` details:
- must be executed in its own `browser_action` call
- captures the full current page as a PNG
- returns `screenshotPath` with the saved local file path
- `elementId` is optional and currently ignored for page-level captures

## Commands

### `/browse-debug-toggle`
Toggles debug rendering for this Pi session.
When enabled, all visible tool panels in the session show:
- the raw `browse` tool response content sent back to the agent
- the raw `browser_action` request args sent by the agent

The toggle is restored from session history, so branch navigation, resume, and forks keep the latest setting for that branch/session.

### `/browser-sessions-toggle`
Toggles the live browser sessions panel above the editor.
The panel is hidden by default and does **not** add output to the AI conversation context.
When visible, the default truncated view shows the total session count; press `Ctrl+Alt+B` to toggle full output.

### `/browser-close-all`
Closes all live browser sessions and clears the panel.
It does **not** add output to the AI conversation context.

## Behavior

- uses headless Chrome via Puppeteer
- each browser session is isolated by tab/page
- multiple sessions can exist at the same time
- each session has its own snapshot state and actionable elements
- operations are serialized per session with a mutex, so actions within one session do not race each other
- different sessions can be used for parallel browsing tasks
- actionable elements are addressed by `elementId`
- actions require the latest `snapshotId` for that session
- if tool execution is cancelled, the corresponding session is closed
- idle sessions are closed automatically after their timeout expires
- when all sessions are closed and the browser stays idle long enough, the shared Chrome instance is closed too
- large rendered text is truncated safely and saved to a temp file when needed
- tool result summaries show `ctx=<size>`, the bytes written to the tool result content stored in session context

## Configuration

Environment variables:
- `PI_BROWSE_CHROME_PATH` - override Chrome/Chromium executable path
- `PI_BROWSE_BROWSER_IDLE_TIMEOUT_MS` - shared browser idle lifetime in milliseconds after all sessions are gone, default `300000`
- `PI_BROWSE_NAVIGATION_TIMEOUT_MS` - page navigation timeout in milliseconds, default `30000`
- `PI_BROWSE_POST_LOAD_WAIT_MS` - extra delay after load before extracting text, default `750`
- `PI_BROWSE_SESSION_TIMEOUT_MS` - default per-session idle timeout in milliseconds, default `300000`

Notes:
- set `PI_BROWSE_BROWSER_IDLE_TIMEOUT_MS=0` to keep the shared browser alive until Pi exits
- set `sessionTimeoutMs: 0` on a tool call to keep that session alive until Pi exits

## Install

Install from GitHub:

```bash
pi install https://github.com/eroshan/pi-browse-tool.git
```

Or install from a local path during development:

```bash
pi install /absolute/path/to/pi-browse-tool
```

For a project-local install, use:

```bash
pi install -l https://github.com/eroshan/pi-browse-tool.git
# or
pi install -l /absolute/path/to/pi-browse-tool
```

After installation, Pi loads the extension from the package manifest in `package.json`.

## Development notes

The extension can also live in `~/.pi/agent/extensions/pi-browse-tool/` and be auto-discovered by Pi during local development.
After editing code or dependencies, run `/reload` in Pi.
