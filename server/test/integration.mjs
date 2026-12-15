// Hermetic integration test for the MCP server plumbing.
// Spawns the real server on a throwaway port, attaches a FAKE extension (so no
// real Chrome is needed), drives it through a real MCP stdio client, and asserts
// the new surface: the `ping` health tool, and forwarding of `viaDebugger` (exec)
// and `bodies` (network_capture). Run: `node test/integration.mjs` from server/.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket } from 'ws';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'index.js');
const PORT = 9333; // throwaway; avoids the real bridge on 9223

let passed = 0;
const fails = [];
function check(name, cond) { if (cond) { passed++; console.log('  ✅ ' + name); } else { fails.push(name); console.log('  ❌ ' + name); } }
const textOf = (r) => r.content?.[0]?.text ?? '';
const jsonOf = (r) => JSON.parse(textOf(r));

// A fake extension: records every action it receives, replies with canned results.
const received = [];
function connectFakeExt(handlers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.on('open', () => ws.send(JSON.stringify({ hello: 'ext' })));
    ws.on('error', reject);
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.hello) return;
      received.push({ action: m.action, params: m.params });
      let result, error;
      try { result = handlers[m.action] ? handlers[m.action](m.params) : { echoed: m.params }; }
      catch (e) { error = String(e.message); }
      ws.send(JSON.stringify({ id: m.id, result, error }));
    });
    // resolve once the hello has surely been processed
    setTimeout(() => resolve(ws), 300);
  });
}

const handlers = {
  ping: () => ({ pong: true, version: '0.5.0', tabCount: 3, commandCount: 7, connectedSince: 1, lastAction: 'ping', lastActionAt: 2, now: 3 }),
  exec: (p) => (p.viaDebugger ? 'DBG:' + p.code : 'MAIN:' + p.code),
  network_capture: (p) => (p.action === 'start'
    ? { ok: true, capturing: true, tabId: p.tabId, bodies: !!p.bodies }
    : { count: 1, bodies: true, requests: [{ url: 'https://x/api', status: 200, body: '{"a":1}', base64Encoded: false, bodyBytes: 7 }] }),
  // 1x1 transparent PNG; the extension always returns the { dataUrl } shape.
  screenshot: () => ({ dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC' }),
  press_key: (p) => ({ ok: true, key: p.key }),
  select: (p) => ({ ok: true, value: p.value ?? null, label: p.label ?? null, index: p.index ?? null }),
  emulate_media: (p) => ({ ok: true, colorScheme: p.colorScheme ?? null, reset: !!p.reset }),
  wait_for: (p) => ({ ok: true, networkIdle: !!p.networkIdle, waitedMs: 1 }),
  scroll: (p) => ({ ok: true, scrollX: 0, scrollY: p.y ?? 400, maxScrollX: 0, maxScrollY: 1200, viewportWidth: 1280, viewportHeight: 800, atTop: false, atBottom: false }),
  drag: (p) => ({ ok: true, from: { x: p.fromX ?? 10, y: p.fromY ?? 20 }, to: { x: p.toX ?? 100, y: p.toY ?? 200 }, steps: p.steps ?? 10 }),
  fill_form: (p) => ({ ok: true, count: p.fields.length, failed: 0, results: p.fields.map((f) => ({ ok: true, target: f.ref || f.selector })) }),
  handle_dialog: (p) => ({ ok: true, action: p.action, ...(p.promptText != null ? { promptText: p.promptText } : {}) }),
  emulate: (p) => (p.reset ? { ok: true, reset: true } : { ok: true, applied: { network: p.network, width: p.width, height: p.height } }),
  click: (p) => ({ ok: true, clicked: p.x != null ? { x: p.x, y: p.y } : (p.ref || p.selector), button: p.button || 'left', clickCount: p.clickCount || 1 }),
  navigate: (p) => ({ ok: true, tabId: p.tabId, action: p.action || 'url', ...(p.url ? { url: p.url } : {}) }),
};

const transport = new StdioClientTransport({ command: 'node', args: [SERVER], env: { ...process.env, BRIDGE_PORT: String(PORT) } });
const client = new Client({ name: 'test', version: '1.0.0' });

let extWs;
try {
  await client.connect(transport);
  extWs = await connectFakeExt(handlers);

  // 1. tool registration + schemas
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  console.log('\nTool registration:');
  const instructions = client.getInstructions() ?? '';
  check('server instructions require closing agent-created tabs',
    instructions.includes('open_tab') && instructions.includes('close_tab'));
  check('server instructions preserve pre-existing user tabs',
    instructions.includes('pre-existing tab'));
  check('open_tab description includes cleanup guidance',
    byName.open_tab?.description?.includes('close_tab'));
  check('close_tab description preserves pre-existing tabs',
    byName.close_tab?.description?.includes('pre-existing tab'));
  check('ping tool registered', !!byName.ping);
  check('tool count remains stable and discoverable', tools.length === 25 && byName.list_tabs && byName.open_tab);
  const explicitTabTools = [
    'exec', 'read', 'snapshot', 'click', 'fill', 'hover', 'wait_for', 'console_capture',
    'navigate', 'close_tab', 'screenshot', 'press_key', 'select', 'emulate_media', 'upload_file',
    'scroll', 'drag', 'fill_form', 'handle_dialog', 'emulate',
  ];
  check('tab-targeting schemas require explicit tabId', explicitTabTools.every((name) => byName[name]?.inputSchema?.required?.includes('tabId')));
  check('exec exposes viaDebugger param', !!byName.exec?.inputSchema?.properties?.viaDebugger);
  check('network_capture exposes bodies param', !!byName.network_capture?.inputSchema?.properties?.bodies);
  check('screenshot exposes viewport params', !!byName.screenshot?.inputSchema?.properties?.width
    && !!byName.screenshot?.inputSchema?.properties?.height
    && !!byName.screenshot?.inputSchema?.properties?.fullPage);
  check('screenshot exposes selector (element clip)', !!byName.screenshot?.inputSchema?.properties?.selector);
  check('press_key tool registered', !!byName.press_key?.inputSchema?.properties?.key);
  check('select tool registered', !!byName.select?.inputSchema?.properties?.value);
  check('emulate_media tool registered', !!byName.emulate_media?.inputSchema?.properties?.colorScheme);
  check('wait_for exposes networkIdle param', !!byName.wait_for?.inputSchema?.properties?.networkIdle);
  check('click exposes coordinate/button/clickCount params', !!byName.click?.inputSchema?.properties?.x
    && !!byName.click?.inputSchema?.properties?.y
    && !!byName.click?.inputSchema?.properties?.button
    && !!byName.click?.inputSchema?.properties?.clickCount);
  check('navigate exposes action + ignoreCache params', !!byName.navigate?.inputSchema?.properties?.action
    && !!byName.navigate?.inputSchema?.properties?.ignoreCache);
  check('scroll tool registered', !!byName.scroll?.inputSchema?.properties?.direction
    && !!byName.scroll?.inputSchema?.properties?.intoView);
  check('drag tool registered', !!byName.drag?.inputSchema?.properties?.fromRef
    && !!byName.drag?.inputSchema?.properties?.toX);
  check('fill_form tool registered', !!byName.fill_form?.inputSchema?.properties?.fields);
  check('handle_dialog tool registered', !!byName.handle_dialog?.inputSchema?.properties?.action
    && !!byName.handle_dialog?.inputSchema?.properties?.promptText);
  check('emulate tool registered', !!byName.emulate?.inputSchema?.properties?.network
    && !!byName.emulate?.inputSchema?.properties?.geolocation);

  // 2. ping — healthy (extension connected)
  console.log('\nping (healthy):');
  const ping = jsonOf(await client.callTool({ name: 'ping', arguments: {} }));
  check('ping ok:true', ping.ok === true);
  check('ping reports server role', ping.server?.role === 'hub' && ping.server?.port === PORT);
  check('ping reports generic capability guarantees', ping.server?.capabilities?.explicitTabTargeting === true && ping.server?.capabilities?.activeTabFallback === false);
  check('ping round-trips to extension (pong)', ping.extension?.pong === true && ping.extension?.version === '0.5.0');

  // 3. exec forwards viaDebugger
  console.log('\nexec viaDebugger forwarding:');
  const e1 = textOf(await client.callTool({ name: 'exec', arguments: { code: 'return 1', tabId: 1, viaDebugger: true } }));
  check('viaDebugger:true reaches extension', received.some((r) => r.action === 'exec' && r.params.viaDebugger === true));
  check('viaDebugger result routed back', e1 === 'DBG:return 1');
  const e2 = textOf(await client.callTool({ name: 'exec', arguments: { code: 'return 2', tabId: 1 } }));
  check('default exec stays MAIN world', e2 === 'MAIN:return 2');
  // tabId is required on exec (v0.4.0 contract): omitting it must be rejected, not forwarded.
  const noTab = await client.callTool({ name: 'exec', arguments: { code: 'return 3' } }).catch((e) => ({ threw: String(e?.message || e) }));
  check('exec without tabId is rejected by schema', noTab.threw != null || noTab.isError === true);

  // 4. network_capture forwards bodies
  console.log('\nnetwork_capture bodies forwarding:');
  const nStart = jsonOf(await client.callTool({ name: 'network_capture', arguments: { action: 'start', tabId: 5, bodies: true } }));
  check('bodies:true + tabId reach extension', received.some((r) => r.action === 'network_capture' && r.params.bodies === true && r.params.tabId === 5));
  check('start echoes bodies:true', nStart.bodies === true && nStart.tabId === 5);
  const nStop = jsonOf(await client.callTool({ name: 'network_capture', arguments: { action: 'stop' } }));
  check('stop returns request with a body', nStop.requests?.[0]?.body === '{"a":1}');

  // 5. screenshot forwards viewport params and returns an image block
  console.log('\nscreenshot device-emulation forwarding:');
  const shotEmu = await client.callTool({ name: 'screenshot', arguments: { tabId: 7, width: 390, height: 844, deviceScaleFactor: 2, fullPage: true } });
  check('viewport params reach extension', received.some((r) => r.action === 'screenshot' && r.params.width === 390 && r.params.height === 844 && r.params.deviceScaleFactor === 2 && r.params.fullPage === true));
  check('emulated capture returns an image block', shotEmu.content?.[0]?.type === 'image' && shotEmu.content?.[0]?.mimeType === 'image/png');
  const shotDefault = await client.callTool({ name: 'screenshot', arguments: { tabId: 7 } });
  check('default capture omits viewport params', received.some((r) => r.action === 'screenshot' && r.params.width === undefined && r.params.height === undefined));
  check('default capture returns an image block', shotDefault.content?.[0]?.type === 'image');
  const shotClip = await client.callTool({ name: 'screenshot', arguments: { tabId: 7, selector: '[role=dialog]' } });
  check('element-clip selector reaches extension', received.some((r) => r.action === 'screenshot' && r.params.selector === '[role=dialog]'));
  check('element-clip returns an image block', shotClip.content?.[0]?.type === 'image');

  // 6. QA primitives: press_key / select / emulate_media forwarding
  console.log('\nQA primitives forwarding:');
  const pk = jsonOf(await client.callTool({ name: 'press_key', arguments: { tabId: 7, key: 'Escape', modifiers: ['Shift'], selector: '#f' } }));
  check('press_key forwards key + modifiers + selector', received.some((r) => r.action === 'press_key' && r.params.key === 'Escape' && Array.isArray(r.params.modifiers) && r.params.modifiers[0] === 'Shift' && r.params.selector === '#f'));
  check('press_key returns ok', pk.ok === true && pk.key === 'Escape');
  const selr = jsonOf(await client.callTool({ name: 'select', arguments: { tabId: 7, selector: '#country', label: 'Iran' } }));
  check('select forwards label match', received.some((r) => r.action === 'select' && r.params.label === 'Iran' && r.params.selector === '#country'));
  check('select returns label', selr.label === 'Iran');
  const em = jsonOf(await client.callTool({ name: 'emulate_media', arguments: { tabId: 7, colorScheme: 'dark' } }));
  check('emulate_media forwards colorScheme', received.some((r) => r.action === 'emulate_media' && r.params.colorScheme === 'dark'));
  check('emulate_media returns ok', em.ok === true && em.colorScheme === 'dark');
  const emReset = jsonOf(await client.callTool({ name: 'emulate_media', arguments: { tabId: 7, reset: true } }));
  check('emulate_media reset forwards', received.some((r) => r.action === 'emulate_media' && r.params.reset === true));
  check('emulate_media reset returns ok', emReset.ok === true && emReset.reset === true);
  const wi = jsonOf(await client.callTool({ name: 'wait_for', arguments: { tabId: 7, networkIdle: true } }));
  check('wait_for networkIdle reaches extension', received.some((r) => r.action === 'wait_for' && r.params.networkIdle === true));
  check('wait_for networkIdle returns ok', wi.ok === true);

  // 6b. Antigravity-benchmarked tools forwarding (scroll, drag, fill_form, handle_dialog, emulate, rich click, history navigate)
  console.log('\nNew browser primitives forwarding:');
  const sc = jsonOf(await client.callTool({ name: 'scroll', arguments: { tabId: 7, direction: 'down', amount: 500 } }));
  check('scroll forwards direction + amount', received.some((r) => r.action === 'scroll' && r.params.direction === 'down' && r.params.amount === 500));
  check('scroll returns metrics', sc.ok === true && sc.scrollY === 400);
  const clk = jsonOf(await client.callTool({ name: 'click', arguments: { tabId: 7, x: 120, y: 240, button: 'right', clickCount: 2 } }));
  check('click forwards x/y/button/clickCount', received.some((r) => r.action === 'click' && r.params.x === 120 && r.params.y === 240 && r.params.button === 'right' && r.params.clickCount === 2));
  check('click returns button + clickCount', clk.ok === true && clk.button === 'right' && clk.clickCount === 2);
  const dr = jsonOf(await client.callTool({ name: 'drag', arguments: { tabId: 7, fromX: 10, fromY: 20, toX: 150, toY: 250, steps: 5 } }));
  check('drag forwards coordinates + steps', received.some((r) => r.action === 'drag' && r.params.fromX === 10 && r.params.toX === 150 && r.params.steps === 5));
  check('drag returns ok', dr.ok === true && dr.steps === 5);
  const ff = jsonOf(await client.callTool({ name: 'fill_form', arguments: { tabId: 7, fields: [{ ref: 'e1', value: 'Alice' }, { selector: '#agree', checked: true }], submit: true } }));
  check('fill_form forwards fields + submit', received.some((r) => r.action === 'fill_form' && r.params.fields?.length === 2 && r.params.submit === true));
  check('fill_form returns count', ff.ok === true && ff.count === 2);
  const hd = jsonOf(await client.callTool({ name: 'handle_dialog', arguments: { tabId: 7, action: 'accept', promptText: 'yes' } }));
  check('handle_dialog forwards action + promptText', received.some((r) => r.action === 'handle_dialog' && r.params.action === 'accept' && r.params.promptText === 'yes'));
  check('handle_dialog returns ok', hd.ok === true && hd.promptText === 'yes');
  const emu = jsonOf(await client.callTool({ name: 'emulate', arguments: { tabId: 7, width: 390, height: 844, network: 'slow3g', cpuThrottling: 4, geolocation: { latitude: 35.7, longitude: 51.4 }, userAgent: 'TestUA' } }));
  check('emulate forwards device/network/cpu/geo/ua', received.some((r) => r.action === 'emulate' && r.params.width === 390 && r.params.network === 'slow3g' && r.params.cpuThrottling === 4 && r.params.geolocation?.latitude === 35.7 && r.params.userAgent === 'TestUA'));
  check('emulate returns ok', emu.ok === true && emu.applied?.network === 'slow3g');
  const navBack = jsonOf(await client.callTool({ name: 'navigate', arguments: { tabId: 7, action: 'back' } }));
  check('navigate forwards action:"back" without url', received.some((r) => r.action === 'navigate' && r.params.action === 'back' && r.params.url === undefined));
  check('navigate back returns ok', navBack.ok === true && navBack.action === 'back');
  const navReload = jsonOf(await client.callTool({ name: 'navigate', arguments: { tabId: 7, action: 'reload', ignoreCache: true } }));
  check('navigate forwards reload + ignoreCache', received.some((r) => r.action === 'navigate' && r.params.action === 'reload' && r.params.ignoreCache === true));
  check('navigate reload returns ok', navReload.ok === true && navReload.action === 'reload');

  // 7. ping — degraded (extension gone) must NOT throw
  console.log('\nping (extension down):');
  extWs.close();
  await new Promise((r) => setTimeout(r, 200));
  const ping2 = jsonOf(await client.callTool({ name: 'ping', arguments: {} }));
  check('ping never throws when ext down', ping2.ok === false);
  check('ping reports extension.connected:false', ping2.extension?.connected === false);
} catch (e) {
  fails.push('harness error: ' + (e?.stack || e));
  console.log('  ❌ harness error:', e?.stack || e);
} finally {
  try { extWs?.close(); } catch {}
  try { await client.close(); } catch {}
}

console.log(`\n${passed} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
