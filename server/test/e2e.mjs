// Real-Chrome end-to-end test suite (zero manual reload, zero touch to user profile).
// Launches an isolated headless Chrome for Testing instance with a temporary copy of
// extension/ patched to an ephemeral BRIDGE_PORT, spawns server/index.js via MCP stdio,
// and exercises every browser primitive against a local HTTP fixture page.
//
// Usage:
//   npm run test:e2e
//   CHROME_BIN=/path/to/chrome node server/test/e2e.mjs
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const SERVER = join(HERE, '..', 'index.js');
const EXT_SRC = join(ROOT, 'extension');
const EXPECTED_VERSION = JSON.parse(readFileSync(join(EXT_SRC, 'manifest.json'), 'utf8')).version;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChromeBinary() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  // Prefer Playwright's Chrome for Testing (supports --load-extension in --headless=new).
  const pwCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pwCache)) {
    const dirs = readdirSync(pwCache)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort()
      .reverse();
    for (const d of dirs) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = join(pwCache, d, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  for (const bin of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-for-testing']) {
    if (existsSync(bin)) return bin;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

let passed = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log('  ✅ ' + name);
  } else {
    fails.push(name + (detail ? ': ' + detail : ''));
    console.log('  ❌ ' + name + (detail ? ' — ' + detail : ''));
  }
}

const chromeBin = findChromeBinary();
if (!chromeBin) {
  console.error('E2E skipped/failed: no Chrome for Testing / Chromium binary found. Set CHROME_BIN to run.');
  process.exit(2);
}

const bridgePort = await getFreePort();
const tmpRoot = mkdtempSync(join(tmpdir(), 'chrome-bridge-e2e-'));
const extDir = join(tmpRoot, 'extension');
const userDataDir = join(tmpRoot, 'profile');
cpSync(EXT_SRC, extDir, { recursive: true });
// Patch the copied extension's PORT constant to our ephemeral test bridge port.
const bgFile = join(extDir, 'background.js');
const bgSrc = readFileSync(bgFile, 'utf8');
if (!/const PORT = \d+;/.test(bgSrc)) {
  throw new Error('Could not find "const PORT = ...;" in extension/background.js');
}
writeFileSync(bgFile, bgSrc.replace(/const PORT = \d+;/, `const PORT = ${bridgePort};`));

let page2Loads = 0;
const HTML_PAGE1 = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>E2E Page 1</title>
  <style>
    body { margin: 0; padding: 20px 20px 1000px 20px; font-family: sans-serif; min-height: 3000px; }
    #scroller { width: 300px; height: 150px; overflow: auto; border: 1px solid #888; }
    #scroller-inner { height: 800px; }
    #canvas { border: 1px solid #333; display: block; margin: 12px 0; }
    #drag-src { width: 80px; height: 40px; background: #4a90e2; color: #fff; user-select: none; }
    #drag-dst { width: 120px; height: 60px; background: #eee; border: 2px dashed #666; margin-top: 20px; }
    #html5-src { width: 80px; height: 40px; background: #e24a90; color: #fff; }
    #html5-dst { width: 120px; height: 60px; background: #fee; border: 2px dashed #c66; margin-top: 10px; }
    #offscreen-dst { margin-top: 1400px; width: 150px; height: 60px; background: #dfd; border: 2px solid #090; }
  </style>
</head>
<body>
  <h1>E2E Fixture Page 1</h1>
  <a id="to-p2" href="/page2">Go to Page 2</a>
  <div id="shadow-host"></div>
  <input id="pw-attr" type="password" value="attr-secret" />
  <input id="submit-btn" type="submit" value="Go" />
  <button id="click-target">Click Me</button>
  <button id="hover-target">Hover Me</button>
  <input id="solo-fill" type="text" placeholder="Solo Fill" />
  <select id="solo-select"><option value="a">Alpha</option><option value="b">Beta</option></select>
  <div id="vanish-me">Temporary Banner</div>
  <article id="read-scope"><h2>Scoped Article</h2><p>Exact scoped paragraph content.</p></article>
  <canvas id="canvas" width="200" height="100"></canvas>
  <div id="scroller"><div id="scroller-inner">Scrollable container content</div></div>
  <form id="qa-form">
    <input id="f-name" name="name" type="text" />
    <textarea id="f-bio" name="bio"></textarea>
    <div id="f-ce" contenteditable="true"></div>
    <select id="f-role" name="role">
      <option value="dev">Developer</option>
      <option value="pm">Product Manager</option>
    </select>
    <input id="f-agree" type="checkbox" />
    <input id="f-disabled" type="checkbox" disabled />
    <input id="f-r1" type="radio" name="plan" value="free" />
    <input id="f-r2" type="radio" name="plan" value="pro" />
    <input id="f-file" type="file" />
    <button type="submit">Submit Form</button>
  </form>
  <div id="drag-src">Drag Me</div>
  <div id="drag-dst">Drop Here</div>
  <div id="html5-src" draggable="true">HTML5 Drag</div>
  <div id="html5-dst">HTML5 Drop</div>
  <div id="offscreen-dst">Offscreen Drop</div>
  <script>
    window.__state = {
      shadowClicked: 0, rightClicked: 0, dblClicked: 0, canvasClicks: [], formSubmits: 0,
      pointerDrag: { down: false, moves: 0, upOnDst: false, upOnOffscreen: false },
      html5Dropped: false, shadowKeyPressed: null, hovered: false, modKey: null,
    };
    const sr = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
    sr.innerHTML = \`
      <label for="sh-input">Shadow Email</label>
      <input id="sh-input" type="text" value="hello@example.com" />
      <button id="sh-btn">Shadow Button</button>
      <div style="margin-top: 900px"><button id="sh-far-btn">Far Shadow Button</button></div>
    \`;
    sr.getElementById('sh-btn').addEventListener('click', () => { window.__state.shadowClicked++; });
    sr.getElementById('sh-input').addEventListener('keydown', (e) => {
      window.__state.shadowKeyPressed = e.key;
      if (e.shiftKey) window.__state.modKey = 'Shift+' + e.key;
    });
    document.getElementById('hover-target').addEventListener('mouseenter', () => { window.__state.hovered = true; });
    const ct = document.getElementById('click-target');
    ct.addEventListener('contextmenu', (e) => { e.preventDefault(); window.__state.rightClicked++; });
    ct.addEventListener('dblclick', () => { window.__state.dblClicked++; });
    const cv = document.getElementById('canvas');
    cv.addEventListener('click', (e) => {
      const r = cv.getBoundingClientRect();
      window.__state.canvasClicks.push({ x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) });
    });
    document.getElementById('qa-form').addEventListener('submit', (e) => { e.preventDefault(); window.__state.formSubmits++; });
    let dragging = false;
    document.getElementById('drag-src').addEventListener('mousedown', () => { dragging = true; window.__state.pointerDrag.down = true; });
    window.addEventListener('mousemove', () => { if (dragging) window.__state.pointerDrag.moves++; });
    window.addEventListener('mouseup', (e) => {
      if (!dragging) return;
      dragging = false;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (el && el.id === 'drag-dst') window.__state.pointerDrag.upOnDst = true;
      if (el && el.id === 'offscreen-dst') window.__state.pointerDrag.upOnOffscreen = true;
    });
    document.getElementById('html5-src').addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', 'payload'); });
    const h5dst = document.getElementById('html5-dst');
    h5dst.addEventListener('dragover', (e) => e.preventDefault());
    h5dst.addEventListener('drop', (e) => { e.preventDefault(); window.__state.html5Dropped = true; });
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/page1') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': ['cb_public=hello123; Path=/', 'cb_secret=httponly_val; Path=/; HttpOnly'],
    });
    res.end(HTML_PAGE1);
  } else if (req.url === '/page2') {
    page2Loads++;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'max-age=3600' });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /><title>E2E Page 2 (#${page2Loads})</title></head><body><h1>Page 2 Load ${page2Loads}</h1></body></html>`);
  } else if (req.url && req.url.startsWith('/api/data')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, marker: 'e2e-body-123' }));
  } else if (req.url === '/csp') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    res.end('<!doctype html><html><head><title>Strict CSP Page</title><style>body{min-height:2000px}</style></head><body><h1>Strict CSP</h1><button id="csp-btn">CSP Button</button></body></html>');
  } else {
    res.writeHead(404);
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// Start MCP server (hub) on our isolated bridgePort BEFORE launching Chrome.
const transport = new StdioClientTransport({
  command: 'node',
  args: [SERVER],
  env: { ...process.env, BRIDGE_PORT: String(bridgePort) },
});
const client = new Client({ name: 'chrome-bridge-e2e', version: '1.0.0' });

let chromeProc = null;
async function callTool(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  if (r.content?.[0]?.type === 'image') return { image: true, isError: !!r.isError, bytes: r.content[0].data?.length || 0 };
  return { text: r.content?.[0]?.text ?? '', isError: !!r.isError };
}
const j = (res) => { try { return JSON.parse(res.text); } catch { return res.text; } };

const openedTabs = [];
try {
  await client.connect(transport);

  chromeProc = spawn(chromeBin, [
    '--headless=new',
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
    `--user-data-dir=${userDataDir}`,
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: 'ignore' });

  // Wait for the isolated extension to connect to our ephemeral hub.
  let ping = null;
  for (let i = 0; i < 40; i++) {
    ping = j(await callTool('ping'));
    if (ping?.ok && ping.extension?.connected !== false && ping.extension?.pong) break;
    await sleep(250);
  }
  console.log(`\nIsolated Chrome E2E (port ${bridgePort}, binary ${chromeBin}):`);

  console.log('\n1. Ping & Tool Discovery:');
  const tools = await client.listTools();
  check('MCP exposes 25 tools', tools.tools.length === 25, `got ${tools.tools.length}`);
  check(`extension connected at v${EXPECTED_VERSION}`, ping?.ok === true && ping.extension?.version === EXPECTED_VERSION, JSON.stringify(ping?.extension));
  if (!ping?.extension?.pong) throw new Error('Isolated Chrome extension did not connect within 10s');

  const opened = j(await callTool('open_tab', { url: `${BASE}/page1`, active: false }));
  const tabId = opened.tabId;
  openedTabs.push(tabId);
  await callTool('wait_for', { tabId, text: 'E2E Fixture Page 1', timeoutMs: 10000 });

  console.log('\n2. Snapshot (Shadow DOM, values, password masking):');
  const tree = (await callTool('snapshot', { tabId })).text || '';
  check('snapshot includes Shadow Button', tree.includes('Shadow Button'));
  check('snapshot resolves <label for> inside ShadowRoot', tree.includes('Shadow Email'));
  check('snapshot shows non-password input value', tree.includes('hello@example.com'));
  check('snapshot masks password HTML value attr (no leak)', !tree.includes('attr-secret'));
  check('snapshot omits redundant value on submit button', !tree.includes('value="Go"'));
  const shBtnMatch = tree.match(/button "Shadow Button" \[ref=(e\d+)\]/);
  const shFarMatch = tree.match(/button "Far Shadow Button" \[ref=(e\d+)\]/);
  check('Shadow Button received ref', !!shBtnMatch);

  console.log('\n3. Click on BACKGROUND tab (Shadow DOM, right-click, dblclick, canvas coords):');
  if (shBtnMatch) {
    const c1 = j(await callTool('click', { tabId, ref: shBtnMatch[1] }));
    check('default click on Shadow DOM ref succeeds', c1.ok === true);
  }
  const c2 = j(await callTool('click', { tabId, selector: '#click-target', button: 'right' }));
  check('right-click returns button:right', c2.ok === true && c2.button === 'right');
  const c3 = j(await callTool('click', { tabId, selector: '#click-target', clickCount: 2 }));
  check('double-click returns clickCount:2', c3.ok === true && c3.clickCount === 2);
  const rect = j(await callTool('exec', { tabId, code: 'const r = document.getElementById("canvas").getBoundingClientRect(); return { x: Math.round(r.left + 50), y: Math.round(r.top + 30) };' }));
  const c4 = j(await callTool('click', { tabId, x: rect.x, y: rect.y }));
  check('coordinate click on canvas succeeds', c4.ok === true);
  const clickState = j(await callTool('exec', { tabId, code: 'return window.__state;' }));
  check('Shadow DOM click fired listener', clickState.shadowClicked === 1);
  check('right-click fired contextmenu on background tab', clickState.rightClicked === 1, `got ${clickState.rightClicked}`);
  check('double-click fired dblclick on background tab', clickState.dblClicked === 1, `got ${clickState.dblClicked}`);
  check('canvas coordinate click landed near (50,30) on background tab', clickState.canvasClicks.length === 1 && Math.abs(clickState.canvasClicks[0].x - 50) <= 2 && Math.abs(clickState.canvasClicks[0].y - 30) <= 2, JSON.stringify(clickState.canvasClicks));

  console.log('\n4. Scroll (window, container, intoView on Shadow DOM):');
  const sc1 = j(await callTool('scroll', { tabId, direction: 'down', amount: 300 }));
  check('window scroll down works', sc1.ok === true && sc1.scrollY >= 250 && sc1.atTop === false);
  const sc2 = j(await callTool('scroll', { tabId, to: 'bottom' }));
  check('window scroll to:bottom works', sc2.ok === true && sc2.atBottom === true);
  const sc3 = j(await callTool('scroll', { tabId, to: 'top' }));
  check('window scroll to:top works', sc3.ok === true && sc3.atTop === true && sc3.scrollY === 0);
  const sc4 = j(await callTool('scroll', { tabId, selector: '#scroller', amount: 200 }));
  check('container scroll with amount only works', sc4.ok === true && sc4.scrollY >= 150);
  if (shFarMatch) {
    const sc5 = j(await callTool('scroll', { tabId, ref: shFarMatch[1], intoView: true }));
    check('scroll intoView on Shadow DOM ref works', sc5.ok === true && sc5.scrolledIntoView === true);
  }
  await callTool('scroll', { tabId, to: 'top' });

  console.log('\n5. wait_for & press_key piercing Shadow DOM (on background tab):');
  check('wait_for selector pierces open Shadow DOM', j(await callTool('wait_for', { tabId, selector: '#sh-btn', timeoutMs: 3000 })).ok === true);
  check('press_key selector pierces open Shadow DOM', j(await callTool('press_key', { tabId, selector: '#sh-input', key: 'Enter' })).ok === true);
  check('press_key delivered Enter to Shadow DOM input on background tab', j(await callTool('exec', { tabId, code: 'return window.__state.shadowKeyPressed;' })) === 'Enter');

  console.log('\n6. fill_form (batch fill + safety checks):');
  const ffBad = j(await callTool('fill_form', {
    tabId,
    fields: [
      { selector: '#f-name', value: 'Partial' },
      { selector: '#does-not-exist', value: 'x' },
      { selector: '#f-disabled', checked: true },
      { selector: '#f-file', value: 'foo.txt' },
    ],
    submit: true,
  }));
  check('fill_form partial failure reports ok:false and failed:3', ffBad.ok === false && ffBad.failed === 3 && ffBad.count === 4);
  check('form was NOT submitted on partial failure', j(await callTool('exec', { tabId, code: 'return window.__state.formSubmits;' })) === 0);
  const ffOk = j(await callTool('fill_form', {
    tabId,
    fields: [
      { selector: '#f-name', value: 'Milad' },
      { selector: '#f-bio', value: 'Engineer' },
      { selector: '#f-ce', value: 'Rich text' },
      { selector: '#f-role', label: 'Product Manager' },
      { selector: '#f-agree', checked: true },
      { selector: '#f-r2', checked: true },
    ],
    submit: true,
  }));
  check('fill_form populates all 6 fields', ffOk.ok === true && ffOk.count === 6 && ffOk.failed === 0);
  const formVals = j(await callTool('exec', {
    tabId,
    code: 'return { name: document.getElementById("f-name").value, bio: document.getElementById("f-bio").value, ce: document.getElementById("f-ce").textContent, role: document.getElementById("f-role").value, agree: document.getElementById("f-agree").checked, r2: document.getElementById("f-r2").checked, submits: window.__state.formSubmits };',
  }));
  check('form DOM values & submit match expected', formVals.name === 'Milad' && formVals.bio === 'Engineer' && formVals.ce === 'Rich text' && formVals.role === 'pm' && formVals.agree === true && formVals.r2 === true && formVals.submits === 1);

  console.log('\n7. Drag & Drop on BACKGROUND tab (on-screen, off-screen, HTML5 draggable):');
  await callTool('scroll', { tabId, to: 'top' });
  const d1 = j(await callTool('drag', { tabId, fromSelector: '#drag-src', toSelector: '#drag-dst', steps: 5 }));
  const ds1 = j(await callTool('exec', { tabId, code: 'return window.__state.pointerDrag;' }));
  check('on-screen pointer drag succeeds on background tab', d1.ok === true && ds1.down && ds1.moves >= 5 && ds1.upOnDst === true, JSON.stringify({ d1, ds1 }));
  await callTool('scroll', { tabId, to: 'top' });
  const d2 = j(await callTool('drag', { tabId, fromSelector: '#drag-src', toSelector: '#offscreen-dst', steps: 5 }));
  const ds2 = j(await callTool('exec', { tabId, code: 'return window.__state.pointerDrag;' }));
  check('off-screen pointer drag scrolls target after mousePressed and drops on target', d2.ok === true && ds2.upOnOffscreen === true, JSON.stringify({ d2, ds2 }));
  await callTool('scroll', { tabId, to: 'top' });
  const d3 = j(await callTool('drag', { tabId, fromSelector: '#html5-src', toSelector: '#html5-dst', steps: 6 }));
  check('HTML5 draggable drop fires drop event on background tab', d3.ok === true && j(await callTool('exec', { tabId, code: 'return window.__state.html5Dropped;' })) === true);

  console.log('\n8. navigate (click link -> back -> forward -> reload ignoreCache):');
  await callTool('scroll', { tabId, to: 'top' });
  await callTool('click', { tabId, selector: '#to-p2' });
  await callTool('wait_for', { tabId, text: 'Page 2 Load', timeoutMs: 5000 });
  const navBack = j(await callTool('navigate', { tabId, action: 'back' }));
  await callTool('wait_for', { tabId, text: 'E2E Fixture Page 1', timeoutMs: 5000 });
  check('navigate back returned to Page 1', navBack.ok === true && navBack.action === 'back');
  const navFwd = j(await callTool('navigate', { tabId, action: 'forward' }));
  await callTool('wait_for', { tabId, text: 'Page 2 Load', timeoutMs: 5000 });
  check('navigate forward returned to Page 2', navFwd.ok === true && navFwd.action === 'forward');
  const loadsBefore = page2Loads;
  const navRel = j(await callTool('navigate', { tabId, action: 'reload', ignoreCache: true }));
  await sleep(500);
  check('navigate reload ignoreCache:true hit server', navRel.ok === true && page2Loads > loadsBefore);

  console.log('\n9. emulate + screenshot + network_capture interop:');
  const emu = j(await callTool('emulate', {
    tabId, width: 390, height: 844, userAgent: 'ChromeBridgeE2E/0.6',
    geolocation: { latitude: 35.6892, longitude: 51.389 }, cpuThrottling: 2, network: 'slow3g',
  }));
  check('emulate applied all overrides', emu.ok === true);
  const emuCheck = j(await callTool('exec', { tabId, code: 'return { w: window.innerWidth, h: window.innerHeight, ua: navigator.userAgent };' }));
  check('emulate viewport (390x844) & UA took effect', emuCheck.w === 390 && emuCheck.h === 844 && emuCheck.ua === 'ChromeBridgeE2E/0.6', JSON.stringify(emuCheck));
  const ss1 = await callTool('screenshot', { tabId });
  check('screenshot while emulated succeeds', ss1.image === true && ss1.bytes > 100);
  const ss2 = await callTool('screenshot', { tabId, width: 800, height: 600 });
  check('screenshot with temp 800x600 succeeds', ss2.image === true && ss2.bytes > 100);
  const afterTempSs = j(await callTool('exec', { tabId, code: 'return { w: window.innerWidth, h: window.innerHeight };' }));
  check('emulate persistent 390x844 viewport restored after temp screenshot', afterTempSs.w === 390 && afterTempSs.h === 844);
  await callTool('network_capture', { action: 'start', tabId, bodies: true });
  await callTool('exec', { tabId, code: `await fetch('${BASE}/api/data', {cache:'no-store'}); return true;` });
  await sleep(500);
  const nc = j(await callTool('network_capture', { action: 'stop' }));
  check('network_capture bodies works alongside emulate', !!(nc.requests || []).find((r) => r.body && r.body.includes('e2e-body-123')));
  await callTool('emulate', { tabId, network: 'offline' });
  const offFetch = j(await callTool('exec', { tabId, code: `try { await fetch('${BASE}/api/data', {cache:'no-store'}); return 'ok'; } catch (e) { return 'failed:' + e.message; }` }));
  check('emulate network:offline blocks fetch', String(offFetch).startsWith('failed:'));
  const rst = j(await callTool('emulate', { tabId, reset: true }));
  check('emulate reset succeeds', rst.ok === true && rst.reset === true);
  const afterReset = j(await callTool('exec', { tabId, code: `const ok = await fetch('${BASE}/api/data', {cache:'no-store'}).then(r => r.ok); return { ua: navigator.userAgent, ok };` }));
  check('emulate reset restores UA and online network', afterReset.ua !== 'ChromeBridgeE2E/0.6' && afterReset.ok === true);

  console.log('\n10. handle_dialog (arm-before-trigger for real prompt, confirm, alert):');
  const fg = j(await callTool('open_tab', { url: `${BASE}/page1`, active: true }));
  const fgTabId = fg.tabId;
  openedTabs.push(fgTabId);
  await callTool('wait_for', { tabId: fgTabId, text: 'E2E Fixture Page 1', timeoutMs: 5000 });
  const arm1 = await callTool('handle_dialog', { tabId: fgTabId, action: 'accept', promptText: 'MiladE2E' });
  check('handle_dialog arms for prompt', !arm1.isError && j(arm1).ok === true && j(arm1).armed === true);
  check('prompt() auto-accepted with promptText "MiladE2E"', j(await callTool('exec', { tabId: fgTabId, code: 'return prompt("Name?", "def");' })) === 'MiladE2E');
  const arm2 = await callTool('handle_dialog', { tabId: fgTabId, action: 'dismiss' });
  check('handle_dialog arms for confirm', !arm2.isError && j(arm2).ok === true && j(arm2).armed === true);
  check('confirm() auto-dismissed (returned false)', j(await callTool('exec', { tabId: fgTabId, code: 'return confirm("Sure?");' })) === false);
  const arm3 = await callTool('handle_dialog', { tabId: fgTabId, action: 'accept' });
  check('handle_dialog arms for alert', !arm3.isError && j(arm3).ok === true && j(arm3).armed === true);
  check('alert() auto-accepted and returned immediately', j(await callTool('exec', { tabId: fgTabId, code: 'alert("Hi"); return "unblocked";' })) === 'unblocked');

  console.log('\n11. Strict CSP page (exec viaDebugger, snapshot, scroll):');
  await callTool('navigate', { tabId, url: `${BASE}/csp` });
  await callTool('wait_for', { tabId, text: 'Strict CSP', timeoutMs: 5000 });
  const cspDbg = j(await callTool('exec', { tabId, viaDebugger: true, code: 'return document.title + ":" + (6 * 7);' }));
  check('exec viaDebugger works on strict-CSP page', cspDbg === 'Strict CSP Page:42', JSON.stringify(cspDbg));
  const cspSnap = (await callTool('snapshot', { tabId })).text || '';
  check('snapshot works on strict-CSP page', cspSnap.includes('CSP Button'));
  const cspScroll = j(await callTool('scroll', { tabId, direction: 'down', amount: 300 }));
  check('scroll works on strict-CSP page', cspScroll.ok === true && cspScroll.scrollY >= 250);

  // Navigate back to /page1 to verify all remaining core bridge tools end-to-end.
  await callTool('navigate', { tabId, url: `${BASE}/page1` });
  await callTool('wait_for', { tabId, text: 'E2E Fixture Page 1', timeoutMs: 5000 });

  console.log('\n12. Core Read, Cookies, Snapshot scoping & List/Close Tabs:');
  const tabsBefore = j(await callTool('list_tabs'));
  check('list_tabs includes our scratch tab', Array.isArray(tabsBefore) && tabsBefore.some((t) => t.tabId === tabId));
  const readText = (await callTool('read', { tabId, format: 'text', selector: '#read-scope' })).text || '';
  check('read text scoped to selector works', readText.includes('Scoped Article') && !readText.includes('Offscreen Drop'));
  const readMd = (await callTool('read', { tabId, format: 'markdown', selector: '#read-scope' })).text || '';
  check('read markdown scoped to selector works', readMd.includes('Scoped Article') && readMd.includes('Exact scoped paragraph'));
  const readHtml = (await callTool('read', { tabId, format: 'html', selector: '#read-scope' })).text || '';
  check('read html returns element markup', readHtml.includes('<h2>Scoped Article</h2>'));
  const snapScoped = (await callTool('snapshot', { tabId, selector: '#qa-form', interactiveOnly: true })).text || '';
  check('snapshot selector + interactiveOnly scopes output', snapScoped.includes('Submit Form') && !snapScoped.includes('Shadow Button'));
  const cookieRes = j(await callTool('cookies', { tabId }));
  const httpOnlyCookie = (cookieRes.cookies || []).find((c) => c.name === 'cb_secret');
  const publicCookie = (cookieRes.cookies || []).find((c) => c.name === 'cb_public');
  check('cookies reads both regular and httpOnly cookies', publicCookie?.value === 'hello123' && httpOnlyCookie?.value === 'httponly_val' && httpOnlyCookie?.httpOnly === true, JSON.stringify(cookieRes.cookies));
  const cookieByUrl = j(await callTool('cookies', { url: `${BASE}/page1` }));
  check('cookies by explicit url works', (cookieByUrl.cookies || []).some((c) => c.name === 'cb_secret'));

  console.log('\n13. Core Act (fill, select, hover, press_key modifiers, upload_file, wait_for gone/networkIdle):');
  check('fill populates solo input', j(await callTool('fill', { tabId, selector: '#solo-fill', value: 'FilledValue' })).ok === true
    && j(await callTool('exec', { tabId, code: 'return document.getElementById("solo-fill").value;' })) === 'FilledValue');
  const selRes = j(await callTool('select', { tabId, selector: '#solo-select', label: 'Beta' }));
  check('select by label updates <select>', selRes.ok === true && selRes.value === 'b'
    && j(await callTool('exec', { tabId, code: 'return document.getElementById("solo-select").value;' })) === 'b');
  check('hover fires mouseenter listener', j(await callTool('hover', { tabId, selector: '#hover-target' })).ok === true
    && j(await callTool('exec', { tabId, code: 'return window.__state.hovered;' })) === true);
  await callTool('press_key', { tabId, selector: '#sh-input', key: 'ArrowDown', modifiers: ['Shift'] });
  check('press_key forwards Shift modifier', j(await callTool('exec', { tabId, code: 'return window.__state.modKey;' })) === 'Shift+ArrowDown');

  const sampleUpload = join(tmpRoot, 'sample-upload.txt');
  writeFileSync(sampleUpload, 'hello upload content');
  const upRes = j(await callTool('upload_file', { tabId, selector: '#f-file', filePaths: [sampleUpload] }));
  const uploadedMeta = j(await callTool('exec', { tabId, code: 'const f = document.getElementById("f-file").files[0]; return f ? { name: f.name, size: f.size } : null;' }));
  check('upload_file sets real file on <input type="file">', upRes.ok === true && uploadedMeta?.name === 'sample-upload.txt' && uploadedMeta?.size === 20, JSON.stringify({ upRes, uploadedMeta }));

  await callTool('exec', { tabId, code: 'setTimeout(() => document.getElementById("vanish-me")?.remove(), 150); return true;' });
  check('wait_for gone:true waits until element disappears', j(await callTool('wait_for', { tabId, selector: '#vanish-me', gone: true, timeoutMs: 3000 })).ok === true);
  check('wait_for networkIdle resolves when quiet', j(await callTool('wait_for', { tabId, networkIdle: true, idleMs: 200, timeoutMs: 3000 })).ok === true);

  console.log('\n14. Observability & Media (console_capture, network_capture webRequest, emulate_media, screenshot clip/fullPage):');
  await callTool('console_capture', { action: 'start', tabId });
  await callTool('exec', { tabId, code: 'console.log("e2e-log-msg"); console.warn("e2e-warn-msg"); console.error("e2e-err-msg"); return true;' });
  const cc = j(await callTool('console_capture', { action: 'stop', tabId }));
  check('console_capture records log/warn/error entries', cc.count >= 3
    && cc.logs.some((l) => l.level === 'log' && l.text.includes('e2e-log-msg'))
    && cc.logs.some((l) => l.level === 'warn' && l.text.includes('e2e-warn-msg'))
    && cc.logs.some((l) => l.level === 'error' && l.text.includes('e2e-err-msg')), JSON.stringify(cc));

  await callTool('network_capture', { action: 'start', tabId });
  await callTool('exec', { tabId, code: `await fetch('${BASE}/api/data?wr=1', {cache:'no-store'}); return true;` });
  await sleep(300);
  const wr = j(await callTool('network_capture', { action: 'stop' }));
  check('network_capture zero-banner webRequest mode captures request', (wr.requests || []).some((r) => r.url.includes('/api/data?wr=1') && r.status === 200), JSON.stringify(wr));

  await callTool('emulate_media', { tabId, colorScheme: 'dark', reducedMotion: 'reduce' });
  const mediaOn = j(await callTool('exec', { tabId, code: 'return { dark: matchMedia("(prefers-color-scheme: dark)").matches, reduced: matchMedia("(prefers-reduced-motion: reduce)").matches };' }));
  check('emulate_media forces dark scheme and reduced motion', mediaOn.dark === true && mediaOn.reduced === true, JSON.stringify(mediaOn));
  await callTool('emulate_media', { tabId, reset: true });
  const mediaOff = j(await callTool('exec', { tabId, code: 'return matchMedia("(prefers-reduced-motion: reduce)").matches;' }));
  check('emulate_media reset clears override', mediaOff === false, JSON.stringify(mediaOff));

  const ssClip = await callTool('screenshot', { tabId, selector: '#read-scope' });
  check('screenshot element-clip returns image', ssClip.image === true && ssClip.bytes > 100);
  const ssFull = await callTool('screenshot', { tabId, fullPage: true });
  check('screenshot fullPage returns image', ssFull.image === true && ssFull.bytes > 100);

  console.log('\n15. Error propagation & explicit close_tab verification:');
  const execErr = await callTool('exec', { tabId, code: 'throw new Error("boom-e2e");' });
  check('exec surfaces thrown JS errors', execErr.isError === true && /boom-e2e/.test(execErr.text), JSON.stringify(execErr));
  const execDbgErr = await callTool('exec', { tabId, viaDebugger: true, code: 'throw new Error("boom-dbg");' });
  check('exec viaDebugger surfaces thrown JS errors', execDbgErr.isError === true && /boom-dbg/.test(execDbgErr.text), JSON.stringify(execDbgErr));
  await callTool('close_tab', { tabId: fgTabId });
  openedTabs.splice(openedTabs.indexOf(fgTabId), 1);
  const tabsAfterClose = j(await callTool('list_tabs'));
  check('close_tab removes tab from list_tabs', !tabsAfterClose.some((t) => t.tabId === fgTabId));
} catch (e) {
  fails.push('harness: ' + (e?.message || e));
  console.log('  ❌ harness error:', e?.stack || e);
} finally {
  for (const id of openedTabs) { try { await callTool('close_tab', { tabId: id }); } catch {} }
  try { await client.close(); } catch {}
  if (chromeProc && !chromeProc.killed) {
    chromeProc.kill('SIGTERM');
    await sleep(300);
    if (!chromeProc.killed) try { chromeProc.kill('SIGKILL'); } catch {}
  }
  server.closeAllConnections?.();
  server.close();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
