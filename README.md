# pi-browser-agent

Tested against Pi 1.9.0

`pi-browser-agent` is a pi extension that starts a local WebSocket broker and registers a browser-driving tool suite for `browser-agent-ext`.

## What it does

- starts a loopback-only broker on `ws://127.0.0.1:7878` by default
- registers the full `browser_*` tool suite at session start, even while the broker or bridge is unavailable
- exposes `activate_browser_agent_tools` as a self-check / status tool
- forwards tool calls to `browser-agent-ext`
- keeps browser-task history on disk for local inspection

## Install

Add the extension to pi from this repo checkout or package it as an npm pi extension.

### Local checkout

```json
{
  "extensions": ["./pi-browser-agent/src/index.ts"]
}
```

### npm package form

When this package is published, the install shape is:

```bash
pi install npm:oira666_pi-browser-agent
```

For the current in-repo state, use the local-checkout form above.

## Runtime requirements

1. A pi session with this extension enabled.
2. Chrome with `browser-agent-ext` loaded unpacked.
3. In the extension options, **Enable pi bridge** must be on.
4. The bridge URL must point at the broker, usually `ws://127.0.0.1:7878`.

## First use in a pi session

All `browser_*` tools are registered at session start independently of broker availability. `activate_browser_agent_tools` remains available as a self-check / status tool:

```text
activate_browser_agent_tools
```

The full toolkit registered for the session is:

- `browser_run_task`
- `browser_get_task_history`
- `browser_list_tasks`
- `browser_get_screenshot`
- `browser_get_html`
- `browser_get_dom_info`
- `browser_get_computed_styles`
- `browser_get_console_logs`
- `browser_get_network`
- `browser_get_accessibility_tree`
- `browser_get_performance_metrics`
- `browser_run_js`
- `browser_create_tab`
- `browser_list_tabs`
- `browser_switch_tab`
- `browser_close_tab`
- `browser_navigate`
- `browser_reload`
- `browser_reload_extension`
- `browser_wait_for`
- `browser_clear_site_data`

## Tab targeting

Create a background tab with `browser_create_tab` and pass its returned ID as `tab_id` to each tab-scoped tool. Inspection tools never navigate: call `browser_navigate` with the same `tab_id` first. Use `browser_switch_tab` or `active: true` on creation only when you intend to bring the tab forward. Clicks, typing, keys and scrolling make the target tab active in its own window, because Chrome drops CDP input to hidden tabs; reads never switch tabs. Tab listing, task history, and bridge maintenance do not target a tab.

## JavaScript input safety

`browser_run_js` sends every supplied script to the Chrome extension's configured AI provider. To read a value, pass code such as `return document.title;`. The extension first tries to translate the source into a validated native plan; if it cannot, the source runs as is in the page (see below). Clicks, focus, typing, keys, shortcuts and scrolling use CDP input by default. It scrolls off-screen targets into view before interacting, then reads their coordinates again. CDP works without the Python service installed.

`browser_run_js` and `browser_run_task` accept an optional `use_native_events` boolean (default `false`). When `true`, input is sent as real OS-level mouse and keyboard events through python-input-control instead of CDP. Use it rarely, only when CDP input does not work (for example the site ignores or detects CDP-dispatched events). It needs the Python service and requires the user to enable Python input in the extension options; otherwise the call fails with `E_NATIVE_INPUT_DISABLED`. The tab is brought to the front and must stay active and visible while it runs, and the real mouse and keyboard are moved.

**`browser_run_js` runs arbitrary JavaScript. Do not turn it back into a bounded interface.** Scripts the translator can express as native actions and DOM reads run as real native input. Every other script — or one whose translation fails — runs AS IS in the page through CDP `Runtime.evaluate` (CSP bypassed, `await` supported, console captured). JavaScript exceptions are returned in `exception`. Requesting remote object handles or disabling promise awaiting is unsupported.

The default script timeout is 120 seconds to include model translation and native input. In Jev mode, translation uses the configured helper LLM, not the Jev choice endpoint. In normal mode it uses the configured browser LLM.

Both decision modes can report a CAPTCHA through the manual-handoff choice. The task ends with `status: "paused"`, `manualRequired: true` and a screenshot handoff when capture succeeds. No solver model or native input runs after that choice. Complete the challenge yourself, then start a new task. This is not automatic CAPTCHA solving.

Use the dedicated inspection tools for HTML, styles, accessibility and other general page inspection. Their trusted internal inspection functions do not go through AI translation. The `world` option does not enable direct page-code execution.

## Configuration

Environment variables:

- `PI_BA_HOST` — broker bind host, default `127.0.0.1`
- `PI_BA_PORT` — broker port, default `7878`
- `PI_BA_TASK_TTL_DAYS` — task-history retention

If another pi instance owns port `7878`, this session connects through it. If acquisition fails, the extension retries in the background.

## Connection status

The status line shows `browser: connected`, `browser: recovering`, or `browser: disconnected`. Transient disconnects and successful recovery do not produce notifications. After 60 seconds without a connection, the extension shows one short warning for that outage and continues retrying quietly. Broker logs and stack traces are not forwarded to the TUI. Use `activate_browser_agent_tools` for on-demand diagnostics.

## Which pi session hosts the browser bridge

Only one pi process hosts the Chrome bridge (port 7878); every other pi session proxies its browser calls through it.

- **`/browser:takeover`** makes the current session the host. The previous host is not killed: it is asked to hand over, releases the port, the taker binds it, then Chrome and the other proxies reconnect to the taker. The previous session keeps running as a proxy.
- **Newest code wins.** A proxy running a newer version than the host takes the bridge over automatically, the same way, so after an update the fleet converges on the newest code whoever won the port race. A host chosen with `/browser:takeover` is left alone. Set `PI_BA_NO_AUTO_TAKEOVER=1` to disable automatic takeovers in a session.

## WSL → Windows Chrome

Loopback usually works with modern WSL setups. If your Windows Chrome cannot reach the broker on `127.0.0.1`:

1. start pi with `PI_BA_HOST=0.0.0.0`
2. find the WSL IP
3. set the extension bridge URL to `ws://<wsl-ip>:7878`

Example:

```bash
PI_BA_HOST=0.0.0.0 pi
```

## Development and release checks

Run `npm ci --ignore-scripts` to install the locked development dependencies, then `npm test` to typecheck and run the suite. The Pi SDK development dependency is pinned to the tested release; tests do not update the manifest or lockfile.

The tests include SDK extension loading, local broker lifecycle checks, and browser-tool protocol tests. `npm run typecheck` checks the currently installed dependencies. Registered tools retain their text/image output and persisted details, and additionally expose JSON-normalized details through Pi's `outputSchema`/`structuredContent` APIs. Failed browser operations set `isError: true` so Pi and programmatic callers can distinguish failures without parsing text.

Run `EVERGREEN_E2E_MODEL=provider/model npm run test:evergreen` for typechecking, unit, integration and E2E checks. E2E runs the globally installed `$EVERGREEN_PI_BIN` (or `pi` on PATH), with stdin ignored and isolated settings/state. A deterministic local SSE endpoint and WebSocket bridge fixture check full tool declarations, task forwarding, error classification, session persistence, history across process restarts and listener cleanup. A live call using `$EVERGREEN_E2E_MODEL` checks model discovery and use of local browser history without Chrome; it uses your provider credentials and incurs model usage. Integration tests exercise task tools through the primary/secondary broker chain. These tests do not replace a live Chrome check; see [EVERGREEN.md](EVERGREEN.md) for scope and weak points.

Before every release, update the tested-against line above to the actual Pi version that passed the checks, and keep the supported Pi peer range in `package.json` accurate. See `AGENTS.md` for the release and code quality rules.

## Notes

- The broker never synthesizes browser input. Browser actions still go through the extension runtime and its configured input backend.
- Large text results are truncated and the full payload is spilled to a temp file.
- Large screenshots are spilled to a temp file instead of being inlined.
