// Deterministic protocol/lifecycle coverage using real server processes and a
// fake extension. This deliberately exercises the WebSocket contract instead
// of snapshotting implementation details.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket } from 'ws';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import net from 'node:net';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'index.js');
const PORT = 9334;
const env = { ...process.env, BRIDGE_PORT: String(PORT) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(predicate, timeout = 5000, step = 50) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await sleep(step);
  }
  return false;
}

let passed = 0;
const fails = [];
function check(name, condition) {
  if (condition) { passed++; console.log('  ✅ ' + name); }
  else { fails.push(name); console.log('  ❌ ' + name); }
}
const textOf = (r) => r.content?.[0]?.text ?? '';
const jsonOf = (r) => JSON.parse(textOf(r));
function portIsClosed() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: PORT });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
  });
}

const handlers = {
  ping: () => ({ pong: true, version: '0.5.0', tabCount: 1, now: Date.now() }),
  list_tabs: () => [{ tabId: 11, url: 'https://example.test/', title: 'Fixture', active: true }],
  exec: (p) => p.code === 'hang' ? undefined : { echoed: p.code, tabId: p.tabId },
  wait_for: (p) => p.timeoutMs === 1 ? undefined : { ok: true, waitedMs: 1 },
};

function connectFakeExtension() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.on('open', () => ws.send(JSON.stringify({ hello: 'ext' })));
    ws.on('error', reject);
    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString());
      if (msg.hello) return;
      const handler = handlers[msg.action];
      if (!handler) return ws.send(JSON.stringify({ id: msg.id, result: { ok: true, action: msg.action, params: msg.params } }));
      const result = handler(msg.params || {});
      if (result !== undefined) ws.send(JSON.stringify({ id: msg.id, result }));
    });
    setTimeout(() => resolve(ws), 100);
  });
}

function rawControllerFrame(frame) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    ws.on('open', () => { ws.send(JSON.stringify({ hello: 'ctl' })); setTimeout(() => ws.send(frame), 30); });
    ws.on('message', (buf) => { resolve(JSON.parse(buf.toString())); ws.close(); });
    ws.on('error', reject);
  });
}

const firstTransport = new StdioClientTransport({ command: 'node', args: [SERVER], env, stderr: 'pipe' });
const first = new Client({ name: 'lifecycle-one', version: '1.0.0' });
const secondTransport = new StdioClientTransport({ command: 'node', args: [SERVER], env, stderr: 'pipe' });
const second = new Client({ name: 'lifecycle-two', version: '1.0.0' });
let ext;
try {
  await first.connect(firstTransport);
  ext = await connectFakeExtension();
  await second.connect(secondTransport);

  const tools = await second.listTools();
  const pingTool = tools.tools.find((t) => t.name === 'ping');
  check('second MCP client connects as a controller', jsonOf(await second.callTool({ name: 'ping', arguments: {} })).server?.role === 'controller');
  check('ping exposes generic capability discovery', jsonOf(await first.callTool({ name: 'ping', arguments: {} })).server?.capabilities?.toolDiscovery === 'MCP tools/list');
  check('all MCP clients see the same stable tool schema', !!pingTool?.inputSchema && tools.tools.some((t) => t.name === 'exec' && t.inputSchema.required?.includes('tabId')));

  const malformed = await rawControllerFrame('{not-json');
  check('malformed controller command gets an explicit error envelope', malformed.t === 'error' && /malformed JSON/.test(malformed.error));
  const invalid = await rawControllerFrame(JSON.stringify({ t: 'cmd', cid: 'bad' }));
  check('incomplete controller command gets an explicit error envelope', invalid.t === 'error' && invalid.cid === 'bad');

  const concurrent = await Promise.all([
    second.callTool({ name: 'list_tabs', arguments: {} }),
    second.callTool({ name: 'exec', arguments: { code: 'return 1', tabId: 11 } }),
  ]);
  check('concurrent controller requests both round-trip', jsonOf(concurrent[0])[0]?.tabId === 11 && jsonOf(concurrent[1]).tabId === 11);

  const localPending = first.callTool({ name: 'exec', arguments: { code: 'hang', tabId: 11 } });
  const pending = second.callTool({ name: 'exec', arguments: { code: 'hang', tabId: 11 } });
  await sleep(100);
  ext.close();
  const [localPendingResult, pendingResult] = await Promise.all([localPending, pending]);
  check('hub-local pending call is rejected when extension disconnects', localPendingResult.isError === true && /extension disconnected/.test(textOf(localPendingResult)));
  check('pending call is rejected when extension disconnects', pendingResult.isError === true && /extension disconnected/.test(textOf(pendingResult)));

  ext = await connectFakeExtension();
  const afterReconnect = jsonOf(await first.callTool({ name: 'list_tabs', arguments: {} }));
  check('extension reconnect restores hub forwarding', afterReconnect[0]?.tabId === 11);

  const timed = second.callTool({ name: 'wait_for', arguments: { tabId: 11, timeoutMs: 1 } });
  const timedResult = await timed;
  check('unanswered command reaches the MCP timeout envelope', timedResult.isError === true && /Timed out after/.test(textOf(timedResult)));

  const firstPid = firstTransport.pid;
  process.kill(firstPid, 'SIGKILL');
  check('controller promotes after hub death', await eventually(async () => {
    const result = jsonOf(await second.callTool({ name: 'ping', arguments: {} }).catch(() => ({ content: [{ text: '{}' }] })));
    return result.server?.role === 'hub';
  }, 7000));
  try { ext.close(); } catch {}
  ext = await connectFakeExtension();
  check('promoted hub accepts a reconnected extension', jsonOf(await second.callTool({ name: 'list_tabs', arguments: {} }))[0]?.tabId === 11);
} catch (error) {
  fails.push('harness error: ' + (error?.stack || error));
  console.log('  ❌ harness error:', error?.stack || error);
} finally {
  try { ext?.close(); } catch {}
  try { await first.close(); } catch {}
  try { await second.close(); } catch {}
  check('server shutdown releases the loopback listener', await eventually(portIsClosed, 2000));
}

console.log(`\n${passed} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
