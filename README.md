# Chrome Bridge (MCP)

Let any MCP client drive your **real, everyday Chrome** — read pages, run JavaScript, navigate, screenshot,
capture network, upload files, open/close tabs — **without stealing window focus** and (almost entirely)
**without a debugger banner**.

Two parts:
- `extension/` — an MV3 Chrome extension that auto-connects to a localhost WebSocket and executes
  commands. Reads/execs via `chrome.scripting` (MAIN world). Operates on any tab by `tabId`; never
  activates/raises a tab (the one exception: `screenshot` of a *background* tab briefly flashes it).
- `server/` — a standard MCP **stdio** server (Node) that any MCP client can spawn as a child process; it
  relays tool calls to the extension over `ws://127.0.0.1:9223`. The server has no client- or
  application-specific concepts.

## Tools (25)

**Every tab-targeting tool requires an explicit `tabId`** — get one from `list_tabs` (drive a tab
that's already open) or `open_tab` (start fresh). The bridge **never** falls back to your focused tab,
so a session can't hijack the page you're working on. Only `list_tabs` and `open_tab` take no `tabId`
(`cookies` accepts `tabId` **or** `url`; `network_capture`'s `tabId` is an optional filter).

**Read & understand**
- `list_tabs` → `[{tabId, url, title, active}]`. Start here to pick a tab.
- `read {tabId, selector?, format?}` → page content as `text` (default), `html` (outerHTML), or
  `markdown` (main/article content, clean). Optionally scoped to a selector. Works on every site
  incl. strict-CSP (no eval).
- `snapshot {tabId, selector?, interactiveOnly?}` → an indented accessibility outline of interactive
  elements with stable refs, e.g. `- button "Sign in" [ref=e7]`. Pierces open Shadow DOM and surfaces
  current non-password field values. The token-cheap way to understand a page and act on it — feed the
  refs to `click`/`fill`/`fill_form`/`hover`/`scroll`. No eval, so it works on strict-CSP sites.
- `cookies {tabId|url}` → cookies incl. httpOnly (which `exec` can't see). Read-only.

**Act** (background, no focus change; zero-banner by default, brief CDP only where noted)
- `click {ref?|selector?|x?, y?, button?, clickCount?, tabId}` → click by snapshot ref (preferred), CSS
  selector, or viewport pixel coordinates `(x, y)` (for `<canvas>`, maps, SVGs, or screenshots). Default
  left single-click on `ref`/`selector` is zero-banner and pierces open Shadow DOM; `x`+`y`,
  `button:"right"|"middle"`, or `clickCount:2|3` dispatch trusted mouse events via CDP (brief banner).
- `drag {fromRef?|fromSelector?|fromX?, fromY?, toRef?|toSelector?|toX?, toY?, steps?, tabId}` → drag
  and drop with smooth interpolated mouse moves via CDP (sliders, Kanban/sortable lists, canvas). Brief
  banner, then detaches.
- `fill {ref?|selector?, value, submit?, tabId}` → set an input/textarea/contenteditable (native
  setter + input/change events for React/Vue); `submit:true` presses Enter / submits the form.
- `fill_form {fields[], submit?, tabId}` → batch-fill multiple inputs, textareas, contenteditables,
  `<select>` dropdowns, checkboxes, and radio buttons in a single zero-banner round-trip.
- `select {ref?|selector?, value?|label?|index?, tabId}` → set a native `<select>` by option value,
  visible label, or index, firing input/change (what `fill` can't do). No banner.
- `scroll {tabId, direction?, amount?, to?, x?, y?, ref?, selector?, intoView?}` → scroll the page or a
  scrollable container (`direction:"down"|"up"|"left"|"right"`, `to:"top"|"bottom"`, exact `x`/`y`, or
  `intoView:true`). Zero banner, works on strict-CSP sites, returns scroll bounds (`atTop`/`atBottom`).
- `press_key {key, modifiers?, selector?, tabId}` → press a key (`Enter`, `Escape`, `Tab`,
  `Backspace`, `ArrowDown`, …, or a single char), optionally focusing `selector` first — the keyboard
  primitive `fill` lacks (close a modal, submit, Tab through focus). **Uses the debugger** → briefly
  shows the "debugging this browser" bar, then detaches.
- `hover {ref?|selector?, tabId}` → dispatch real pointer/mouse-over events. Opens JS-driven hover
  menus (React/Vue/jQuery `onmouseenter`/`onmouseover`); **pure-CSS `:hover` menus won't open** —
  synthetic events can't drive CSS `:hover` (that needs the debugger, which we avoid).
- `handle_dialog {action:"accept"|"dismiss", promptText?, tabId}` → arm a one-shot handler to accept
  or dismiss the next native JS dialog (`alert`/`confirm`/`prompt`/`beforeunload`) via CDP (call right
  before the action that triggers the dialog). Detaches automatically once handled.
- `navigate {url?, action?, ignoreCache?, tabId}` → background navigation of an existing tab: default
  `action:"url"` opens `url`, `"back"`/`"forward"` traverses tab history, `"reload"` reloads (with
  optional `ignoreCache:true`). Zero banner. (To start fresh, `open_tab` first.)
- `open_tab {url?, active?, newWindow?, incognito?}` → new tab, background by default. `incognito:true`
  = isolated cookie jar (logged out). Returns `{tabId, windowId}`.
- `close_tab {tabId}`
- `exec {code, tabId}` → run JS (async body; `return`/`await`), returns the JSON value. MAIN world,
  no banner. Strict-CSP pages (GitHub/Google) can block eval → returns `null` there.

**Wait, capture, upload**
- `wait_for {tabId, selector?, text?, gone?, networkIdle?, idleMs?, timeoutMs?}` → poll until a
  selector appears (or disappears with `gone:true`), text is present, the tab settles
  (`networkIdle:true` — no in-flight requests for `idleMs`, default 500ms), or (with none) the page
  finishes loading. Use `networkIdle` after `navigate`/`click` so multi-step flows don't race.
- `screenshot {tabId, width?, height?, deviceScaleFactor?, mobile?, fullPage?, selector?}` → PNG image.
  Default mode captures at the real window size; if the tab isn't frontmost it briefly flashes to front
  to render, then restores focus. Pass `width` **and** `height` for a device-emulated capture (e.g.
  `{width:390, height:844}` for a phone viewport) — rendered off-screen via CDP, so it does **not**
  change focus or resize the real window (`deviceScaleFactor` default 2, `mobile` default true,
  `fullPage:true` captures the whole scrollable page). Pass `selector` to clip to a single element (a
  card/modal), composable with the viewport params. The CDP modes (any of `width`/`height`/`selector`)
  briefly show Chrome's "being debugged" banner while attached (same trade-off as `exec
  viaDebugger`/`upload_file`), then detach.
- `emulate {tabId, width?, height?, deviceScaleFactor?, mobile?, network?, cpuThrottling?, geolocation?, userAgent?, reset?}` →
  persistently emulate viewport size, network conditions (`offline`|`slow3g`|`fast3g`|`4g`|`online`),
  CPU throttling, geolocation, and/or user-agent across subsequent `snapshot`/`click`/`scroll`/`screenshot`
  calls. Holds a debugger session until `reset:true` clears all overrides and detaches.
- `emulate_media {tabId, colorScheme?, reducedMotion?, media?, reset?}` → force a tab's CSS media state
  for theme/motion/print QA (`colorScheme:"dark"`, `reducedMotion:"reduce"`, `media:"print"`). The
  override **persists** across later `navigate`/`exec`/`screenshot` on that tab (it holds a debugger
  session, so the "being debugged" banner stays up) until `reset:true` clears it and detaches.
- `network_capture {action:"start"|"stop", tabId?}` → record requests (url/method/type/status/timing)
  via webRequest (optionally scoped to one tab). No response bodies (use `exec`+`fetch` for those).
- `console_capture {action:"start"|"stop", tabId}` → record console logs + uncaught errors
  (`{level, text, t}`). No banner; the hook resets on full navigation.
- `upload_file {selector, filePaths[], tabId}` → set a file `<input>`'s files. **The one tool that
  uses the debugger** (only way the browser allows it) → flashes the "debugging this browser" bar, then
  detaches.

### The agent loop
Pick a tab first: `list_tabs` to drive one that's already open, or `open_tab` to start fresh — then
thread that `tabId` through every call. Then `snapshot` → act by `ref` (`click`/`fill`/`hover`) →
`wait_for` → `snapshot` again. This lets the LLM drive a page it has never seen — including CSP-locked
ones — without dumping raw HTML into context or guessing selectors, and without ever touching the tab
you're working in. When the task is complete, the agent should use `close_tab` for every tab it created
with `open_tab`; it should never close a pre-existing tab found through `list_tabs` unless explicitly
asked to do so.

## Stable MCP contract

The MCP `tools/list` response is the capability discovery mechanism. The `ping` tool also reports a
generic `server.capabilities` object so a client can distinguish bridge health from extension health
without guessing:

```json
{
  "ok": true,
  "server": {
    "role": "hub",
    "port": 9223,
    "capabilities": {
      "toolDiscovery": "MCP tools/list",
      "explicitTabTargeting": true,
      "activeTabFallback": false
    }
  },
  "extension": { "pong": true, "tabCount": 3 }
}
```

Every successful tool call uses the normal MCP result envelope (`content`). JSON results are one
`text` content item containing JSON; `screenshot` returns one `image` content item. Failures are MCP
errors (`isError`) with a human-readable message. A bridge transport failure is reported separately
from a browser action failure, so clients can retry a disconnected hub or extension safely.

Required inputs are part of the schemas returned by `tools/list`. Every tab-targeting operation
requires the numeric `tabId` returned by `list_tabs` or `open_tab`; there is no focused-tab fallback.
`open_tab` and `list_tabs` are the only operations that do not require a target tab (and `cookies`
may use an explicit `url`). This rule is enforced in the extension as well as in the MCP schemas.

The WebSocket wire messages are intentionally small and stable: the extension receives
`{"id","action","params"}` and replies with `{"id","result"}` or `{"id","error"}`. A
controller sends `{"t":"cmd","cid","action","params"}` to the hub and receives
`{"t":"reply","cid","result"}` or `{"t":"reply","cid","error"}`. Malformed controller
frames receive an explicit `t:"error"` envelope. This pass does not add protocol or package
version negotiation.

## Install

**1. Server deps**
```
cd server && npm install
```

**2. Register with your agent** (run from the repo root)

*Claude Code* (user scope = every project):
```
claude mcp add --scope user chrome-bridge -- node "$(pwd)/server/index.js"
```
Restart Claude Code (`claude --continue`) so the tools load (MCP servers load at startup).

*Codex* — same server, registered in `~/.codex/config.toml`:
```
codex mcp add chrome-bridge -- node "$(pwd)/server/index.js"
```
(equivalently, add by hand:)
```toml
[mcp_servers.chrome-bridge]
command = "node"
args = ["/absolute/path/to/chrome-bridge/server/index.js"]
```
Start a fresh Codex session so it spawns the server. Verify with `codex mcp list` (shows
`chrome-bridge … enabled`) — the `Auth: Unsupported` column just means it's a local stdio server
with no OAuth, which is expected.

**Both at once is fine.** If Claude Code and Codex run together, each spawns its own copy of the
server; the first to bind port `9223` becomes the **hub** (owns the single extension link) and the
rest become **controllers** that forward over the same port (see *Architecture* below). So the two
agents cooperate on one browser instead of fighting over it.

Any other MCP client uses the same child-process contract: execute `node /absolute/path/to/server/index.js`,
keep stdin/stdout reserved for MCP JSON-RPC, and read diagnostics from stderr. Set `BRIDGE_PORT` in
the child environment to choose a different loopback WebSocket port; the extension's `PORT` constant
must match and the extension must then be reloaded. The default is `9223`.

**3. Load the extension in your real Chrome**
- `chrome://extensions` → Developer mode → **Load unpacked** → select this repo's `extension/` folder.
- Popup shows connection status + last action + command count. Auto-connects; no per-tab step.
- Optional: **Details → Allow in Incognito** if you want `open_tab {incognito:true}` to work.

## Sharing & updates
Public repo: **https://github.com/milad-afkhami/chrome-bridge-extension** — clone it and follow
**Install** above. Not on the Chrome Web Store, so: loading unpacked shows Chrome's
*"disable developer-mode extensions"* bubble on some startups → click **Keep** (it stays enabled),
and updates are manual — `git pull`, then reload the extension at `chrome://extensions`.

## Architecture: hub / controller (why it's stable)
Multiple server instances **cooperate** instead of fighting over the port:
- the first to bind `9223` is the **HUB** and owns the single extension connection;
- any later instance (another session, a `claude mcp list` probe) becomes a **CONTROLLER** that forwards
  its tool calls to the hub over the same port;
- if the hub dies, a controller promotes itself and accepts a reconnected extension.

The hub rejects all pending local and forwarded calls when the extension disconnects. Controllers
reject their pending calls when the hub disconnects, then retry election. Each command has a bounded
timeout, and concurrent commands are tracked by independent IDs. Servers close their WebSocket
listeners and sockets on stdin EOF or termination signals; a parent-process watch covers clients that
disappear without closing stdin. A crash-guard (`uncaughtException`/`unhandledRejection`) logs a bug
without taking down unrelated calls.

## Notes / limits
- **Explicit tab targeting:** every tab-targeting tool requires a `tabId` and there is **no
  active-tab fallback** — a call without one errors instead of grabbing your focused tab. Sessions get
  a tab from `list_tabs` (existing) or `open_tab` (fresh). This is a hard guarantee in the extension,
  not just guidance, so "fresh work starts in a fresh tab" holds regardless of how the model behaves.
- **exec + strict CSP:** MAIN-world eval is blocked by some pages' `Content-Security-Policy` (GitHub,
  Google, some banks) → `exec` returns `null` there. `read`/`snapshot`/`click`/`fill`/`navigate`/
  screenshot still work (static functions, no eval).
- **Snapshot refs are ephemeral:** `data-cb-ref="eN"` refs stay valid only until the DOM re-renders or
  the page navigates. Re-`snapshot` before reusing refs; use a CSS `selector` when you need durability.
- **Privileged pages aren't scriptable:** `about:blank`, `chrome://*`, and the Chrome Web Store can't
  be read/exec'd/snapshotted (`<all_urls>` doesn't grant them) — expect an "Extension manifest must
  request permission to access this host" error.
- **Focus:** nothing calls `chrome.tabs.update(..., {active:true})` except `screenshot` of a background
  tab (brief flash-and-restore).
- **Parallelism vs isolation:** drive many tabs in parallel by `tabId` (shared login); true isolation =
  `incognito` windows (separate cookies, logged out). For massive isolated fan-out, Playwright is better.
- **Port:** the server listens on `BRIDGE_PORT` (default `9223`) and binds loopback only. If you use a
  non-default port, change the extension's `PORT` constant to the same value and reload the extension.
- **Authentication:** loopback is the default trusted mode. The server does not expose a non-loopback
  listener or application-specific authorization. A future shared-use mode can add a generic bridge
  session/token handshake without changing browser tool semantics.

## Privacy
The extension can see and act on every tab in your real profile. Tools only touch the tab you pass an
explicit `tabId` for — there is no active-tab fallback, so a session can't wander onto the page you're
working in. Nothing leaves the machine except to the local MCP server on 127.0.0.1.
