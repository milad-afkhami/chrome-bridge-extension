// Hermetic unit tests for extension/background.js command handlers.
// Loads background.js in a sandboxed VM with mocked chrome.* APIs and a minimal
// DOM fixture (including open Shadow DOM) to verify handler logic, CDP session
// lifecycle, error paths, and edge cases without requiring a live Chrome binary.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BG_PATH = join(HERE, '..', 'background.js');

let passed = 0;
const fails = [];
function check(name, cond) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { fails.push(name); console.log('  ❌ ' + name); }
}
async function checkRejects(name, promise, pattern) {
  try {
    await promise;
    fails.push(name + ' (did not reject)');
    console.log('  ❌ ' + name + ' (did not reject)');
  } catch (e) {
    const msg = String((e && e.message) || e);
    const ok = pattern ? pattern.test(msg) : true;
    check(name, ok);
    if (!ok) console.log('     got error:', msg);
  }
}

// ---- Minimal DOM fixture with open Shadow DOM support ----
function createDomFixture() {
  const scrollState = { x: 0, y: 0, width: 1280, height: 2400, innerWidth: 1280, innerHeight: 800 };
  const makeEl = (tag, opts = {}) => {
    const attrs = new Map(Object.entries(opts.attrs || {}));
    const el = {
      tagName: tag.toUpperCase(),
      id: opts.id || '',
      type: opts.type || (opts.attrs && opts.attrs.type) || '',
      value: opts.value ?? '',
      checked: !!opts.checked,
      disabled: !!opts.disabled,
      required: !!opts.required,
      isContentEditable: !!opts.isContentEditable,
      innerText: opts.innerText ?? '',
      textContent: opts.textContent ?? opts.innerText ?? '',
      options: opts.options || [],
      selectedIndex: opts.selectedIndex ?? 0,
      children: [],
      shadowRoot: null,
      scrollLeft: 0,
      scrollTop: 0,
      scrollWidth: opts.scrollWidth ?? 400,
      scrollHeight: opts.scrollHeight ?? 400,
      clientWidth: opts.clientWidth ?? 400,
      clientHeight: opts.clientHeight ?? 200,
      clickedCount: 0,
      focused: false,
      scrolledIntoView: false,
      events: [],
      form: opts.form || null,
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      hasAttribute(k) { return attrs.has(k); },
      getBoundingClientRect() { return opts.rect || { left: 10, top: 20, width: 100, height: 30 }; },
      scrollIntoView() { this.scrolledIntoView = true; },
      focus() { this.focused = true; },
      click() {
        this.clickedCount++;
        if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio')) {
          this.checked = !this.checked;
        }
      },
      dispatchEvent(ev) { this.events.push(ev.type); },
      closest(sel) { return sel === 'form' ? this.form : null; },
    };
    return el;
  };

  const form = { submitted: 0, requestSubmit() { this.submitted++; }, submit() { this.submitted++; } };
  const nameInput = makeEl('input', { id: 'name', type: 'text', value: 'initial', attrs: { placeholder: 'Name' }, form });
  const passInput = makeEl('input', { id: 'pass', type: 'password', value: 'super-secret', attrs: { placeholder: 'Password' }, form });
  const countrySelect = makeEl('select', {
    id: 'country',
    value: 'us',
    selectedIndex: 0,
    options: [
      { value: 'us', textContent: 'United States' },
      { value: 'ir', textContent: 'Iran' },
    ],
    form,
  });
  const agreeBox = makeEl('input', { id: 'agree', type: 'checkbox', checked: false, attrs: { type: 'checkbox' }, form });
  const scroller = makeEl('div', { id: 'scroller', scrollWidth: 400, scrollHeight: 1500, clientWidth: 400, clientHeight: 300 });
  const host = makeEl('div', { id: 'shadow-host' });
  const shadowBtn = makeEl('button', { id: 'shadow-btn', innerText: 'Shadow Save', attrs: { 'aria-selected': 'true' } });

  const matches = (el, sel) => {
    if (sel === '*') return true;
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    const attrM = sel.match(/^\[([^=\]]+)="([^"]*)"\]$/);
    if (attrM) return el.getAttribute(attrM[1]) === attrM[2];
    return el.tagName.toLowerCase() === sel.toLowerCase();
  };
  const makeRoot = (children) => {
    const collectAll = (list, out = []) => {
      for (const c of list) { out.push(c); collectAll(c.children, out); }
      return out;
    };
    return {
      children,
      querySelector(sel) { return collectAll(children).find((c) => matches(c, sel)) || null; },
      querySelectorAll(sel) { return collectAll(children).filter((c) => matches(c, sel)); },
    };
  };

  host.shadowRoot = makeRoot([shadowBtn]);
  const body = makeRoot([nameInput, passInput, countrySelect, agreeBox, scroller, host]);
  const document = {
    body,
    documentElement: { scrollWidth: scrollState.width, scrollHeight: scrollState.height },
    scrollingElement: { scrollWidth: scrollState.width, scrollHeight: scrollState.height },
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    getElementById: (id) => body.querySelector('#' + id),
  };
  const window = {
    get scrollX() { return scrollState.x; },
    get scrollY() { return scrollState.y; },
    innerWidth: scrollState.innerWidth,
    innerHeight: scrollState.innerHeight,
    scrollTo(x, y) {
      scrollState.x = Math.max(0, Math.min(x, scrollState.width - scrollState.innerWidth));
      scrollState.y = Math.max(0, Math.min(y, scrollState.height - scrollState.innerHeight));
    },
    scrollBy(dx, dy) { this.scrollTo(scrollState.x + dx, scrollState.y + dy); },
  };
  return {
    window, document, scrollState,
    els: { form, nameInput, passInput, countrySelect, agreeBox, scroller, host, shadowBtn },
  };
}

// ---- Mock chrome.* environment ----
const dom = createDomFixture();
const tabCalls = [];
const cdpCalls = [];
const attachedTabs = new Set();
let onDetachListener = null;
let failNextCdpMethod = null;

const chromeMock = {
  runtime: {
    lastError: null,
    getManifest: () => ({ version: '0.6.0' }),
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    onMessage: { addListener() {} },
  },
  storage: { local: { get() {}, set() {} } },
  alarms: { create() {}, onAlarm: { addListener() {} } },
  webRequest: {
    onBeforeRequest: { addListener() {} },
    onCompleted: { addListener() {} },
    onErrorOccurred: { addListener() {} },
  },
  tabs: {
    query: async () => [{ id: 7, url: 'https://example.test/', title: 'Example', active: true }],
    update: async (tabId, opts) => { tabCalls.push({ fn: 'update', tabId, opts }); },
    goBack: async (tabId) => { tabCalls.push({ fn: 'goBack', tabId }); },
    goForward: async (tabId) => { tabCalls.push({ fn: 'goForward', tabId }); },
    reload: async (tabId, opts) => { tabCalls.push({ fn: 'reload', tabId, opts }); },
  },
  scripting: {
    executeScript: async ({ func, args }) => {
      // Execute the injected function in a sandbox with our DOM fixture globals.
      const src = `(${func.toString()})(...__args)`;
      const res = vm.runInNewContext(src, {
        __args: args || [],
        document: dom.document,
        window: dom.window,
        getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
        CSS: { escape: (s) => s },
        Event: class Event { constructor(type) { this.type = type; } },
        KeyboardEvent: class KeyboardEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        MouseEvent: class MouseEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } },
        HTMLInputElement: { prototype: {} },
        HTMLTextAreaElement: { prototype: {} },
      });
      return [{ result: res }];
    },
  },
  debugger: {
    onEvent: { addListener() {} },
    onDetach: { addListener(fn) { onDetachListener = fn; } },
    attach: async ({ tabId }) => {
      attachedTabs.add(tabId);
      cdpCalls.push({ method: '__attach', tabId });
    },
    detach: async ({ tabId }) => {
      attachedTabs.delete(tabId);
      cdpCalls.push({ method: '__detach', tabId });
    },
    sendCommand: ({ tabId }, method, params, cb) => {
      cdpCalls.push({ tabId, method, params });
      if (failNextCdpMethod === method) {
        failNextCdpMethod = null;
        chromeMock.runtime.lastError = { message: 'simulated CDP failure on ' + method };
        cb(undefined);
        chromeMock.runtime.lastError = null;
        return;
      }
      if (method === 'Runtime.evaluate') {
        const val = vm.runInNewContext(params.expression, { document: dom.document, window: dom.window });
        cb({ result: { value: val } });
        return;
      }
      cb({});
    },
  },
};

class FakeWebSocket {
  static OPEN = 1; static CONNECTING = 0; static CLOSED = 3;
  constructor() { this.readyState = FakeWebSocket.CLOSED; }
  close() {}
}

const code = readFileSync(BG_PATH, 'utf8') + '\n;globalThis.__handle = handle; globalThis.__dbgRefs = dbgRefs; globalThis.__deviceEmu = deviceEmu;';
const sandbox = {
  chrome: chromeMock,
  WebSocket: FakeWebSocket,
  console: { log() {}, warn() {}, error() {} },
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval() {},
  Date,
  Map,
  Set,
  Promise,
  Error,
  Number,
  String,
  Boolean,
  Array,
  Object,
  Math,
  JSON,
  RegExp,
};
sandbox.globalThis = sandbox;
vm.runInNewContext(code, sandbox, { filename: BG_PATH });
const handle = sandbox.__handle;
const dbgRefs = sandbox.__dbgRefs;
const deviceEmu = sandbox.__deviceEmu;

// ---- Tests ----
console.log('\nnavigate history actions:');
const navUrl = await handle('navigate', { tabId: 7, url: 'https://a.test' });
check('navigate default action:"url" calls tabs.update', navUrl.ok && tabCalls.at(-1).fn === 'update' && tabCalls.at(-1).opts.url === 'https://a.test');
const navBack = await handle('navigate', { tabId: 7, action: 'back' });
check('navigate action:"back" calls tabs.goBack', navBack.ok && navBack.action === 'back' && tabCalls.at(-1).fn === 'goBack');
const navFwd = await handle('navigate', { tabId: 7, action: 'forward' });
check('navigate action:"forward" calls tabs.goForward', navFwd.ok && navFwd.action === 'forward' && tabCalls.at(-1).fn === 'goForward');
const navRel = await handle('navigate', { tabId: 7, action: 'reload', ignoreCache: true });
check('navigate action:"reload" forwards bypassCache', navRel.ok && navRel.ignoreCache === true && tabCalls.at(-1).fn === 'reload' && tabCalls.at(-1).opts.bypassCache === true);
await checkRejects('navigate without url on default action rejects', handle('navigate', { tabId: 7 }), /url is required/);
await checkRejects('navigate without tabId rejects', handle('navigate', { action: 'back' }), /tabId is required/);

console.log('\nsnapshot Shadow DOM + value reporting:');
const snap = await handle('snapshot', { tabId: 7 });
check('snapshot includes open Shadow DOM button', snap.includes('button "Shadow Save"') && snap.includes('selected'));
check('snapshot includes non-password input value', snap.includes('value="initial"'));
check('snapshot masks password input value', !snap.includes('super-secret'));
check('snapshot includes selected <select> label', snap.includes('value="United States"'));
const shadowRef = snap.match(/button "Shadow Save" \[ref=(e\d+)\]/)?.[1];
check('shadow button received a data-cb-ref', !!shadowRef);

console.log('\nclick (zero-banner Shadow DOM + CDP coords/button/clickCount):');
cdpCalls.length = 0;
const cShadow = await handle('click', { tabId: 7, ref: shadowRef });
check('default click finds & clicks element inside open Shadow DOM without CDP', cShadow.ok && dom.els.shadowBtn.clickedCount === 1 && cdpCalls.length === 0);
const cCoords = await handle('click', { tabId: 7, x: 50, y: 80, button: 'right', clickCount: 2 });
check('coordinate right double-click dispatches CDP mouse events', cCoords.ok && cCoords.button === 'right' && cCoords.clickCount === 2
  && cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mousePressed').length === 2);
check('CDP click detaches debugger after completion', !attachedTabs.has(7) && !dbgRefs.has(7));
await checkRejects('click with only x (missing y) rejects', handle('click', { tabId: 7, x: 10 }), /both x and y/);

console.log('\nscroll (window, container, intoView, validation):');
const sDown = await handle('scroll', { tabId: 7, direction: 'down', amount: 500 });
check('scroll down updates window scrollY and metrics', sDown.ok && sDown.scrollY === 500 && sDown.maxScrollY === 1600 && sDown.atTop === false && sDown.atBottom === false);
const sBot = await handle('scroll', { tabId: 7, to: 'bottom' });
check('scroll to:"bottom" reaches bottom', sBot.ok && sBot.atBottom === true && sBot.scrollY === 1600);
const sTop = await handle('scroll', { tabId: 7, to: 'top' });
check('scroll to:"top" reaches top', sTop.ok && sTop.atTop === true && sTop.scrollY === 0);
const sCont = await handle('scroll', { tabId: 7, selector: '#scroller', direction: 'down', amount: 300 });
check('scroll on container updates container scrollTop', sCont.ok && sCont.scrollY === 300 && dom.els.scroller.scrollTop === 300);
const sInto = await handle('scroll', { tabId: 7, ref: shadowRef, intoView: true });
check('scroll intoView works on Shadow DOM ref', sInto.ok && sInto.scrolledIntoView === true && dom.els.shadowBtn.scrolledIntoView === true);
await checkRejects('scroll negative amount rejects', handle('scroll', { tabId: 7, direction: 'down', amount: -10 }), /non-negative/);
await checkRejects('scroll intoView without ref/selector rejects', handle('scroll', { tabId: 7, intoView: true }), /requires ref or selector/);

console.log('\ndrag (coordinates, selectors, steps, cleanup):');
cdpCalls.length = 0;
const dRes = await handle('drag', { tabId: 7, fromX: 0, fromY: 0, toX: 100, toY: 200, steps: 4 });
const moveCalls = cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseMoved');
check('drag dispatches start move + N interpolated moves', dRes.ok && moveCalls.length === 5 && moveCalls.at(-1).params.x === 100 && moveCalls.at(-1).params.y === 200);
check('drag detaches debugger after completion', !attachedTabs.has(7) && !dbgRefs.has(7));
cdpCalls.length = 0;
const dEl = await handle('drag', { tabId: 7, fromRef: shadowRef, toSelector: '#name', steps: 2 });
check('drag resolves Shadow DOM ref + selector centers via CDP', dEl.ok && dEl.from.x === 60 && dEl.to.x === 60 && !dbgRefs.has(7));
await checkRejects('drag missing target rejects', handle('drag', { tabId: 7, fromX: 1, fromY: 2 }), /toRef, toSelector, or toX\+toY/);
await checkRejects('drag invalid steps rejects', handle('drag', { tabId: 7, fromX: 0, fromY: 0, toX: 10, toY: 10, steps: 0 }), /between 1 and 50/);

console.log('\nfill_form (multi-field atomic fill):');
const ff = await handle('fill_form', {
  tabId: 7,
  fields: [
    { selector: '#name', value: 'Milad' },
    { selector: '#country', label: 'Iran' },
    { selector: '#agree', checked: true },
  ],
  submit: true,
});
check('fill_form populates text + select + checkbox and submits', ff.ok && ff.count === 3 && ff.failed === 0
  && dom.els.nameInput.value === 'Milad'
  && dom.els.countrySelect.value === 'ir'
  && dom.els.agreeBox.checked === true
  && dom.els.form.submitted === 1);
const ffPartial = await handle('fill_form', { tabId: 7, fields: [{ selector: '#missing', value: 'x' }] });
check('fill_form reports missing field cleanly', ffPartial.ok === false && ffPartial.failed === 1 && ffPartial.results[0].error === 'not found');
await checkRejects('fill_form empty fields rejects', handle('fill_form', { tabId: 7, fields: [] }), /non-empty array/);

console.log('\nhandle_dialog (accept, promptText, dismiss):');
cdpCalls.length = 0;
const hd1 = await handle('handle_dialog', { tabId: 7, action: 'accept', promptText: 'hello' });
const dlgCall = cdpCalls.find((c) => c.method === 'Page.handleJavaScriptDialog');
check('handle_dialog sends Page.handleJavaScriptDialog with promptText', hd1.ok && dlgCall?.params?.accept === true && dlgCall?.params?.promptText === 'hello');
check('handle_dialog detaches debugger', !attachedTabs.has(7) && !dbgRefs.has(7));
await checkRejects('handle_dialog invalid action rejects', handle('handle_dialog', { tabId: 7, action: 'ignore' }), /accept.*dismiss/);

console.log('\nemulate (persistent session, idempotency, reset, rollback, onDetach):');
cdpCalls.length = 0;
const em1 = await handle('emulate', { tabId: 7, width: 390, height: 844, network: 'slow3g', cpuThrottling: 4, geolocation: { latitude: 35.7, longitude: 51.4 }, userAgent: 'MobileBot' });
check('emulate applies all requested overrides and holds debugger session', em1.ok && attachedTabs.has(7) && dbgRefs.get(7) === 1 && deviceEmu.has(7));
// Repeat call must NOT stack refcount
await handle('emulate', { tabId: 7, network: 'offline' });
check('repeat emulate updates in place without stacking refcount', dbgRefs.get(7) === 1);
const emReset = await handle('emulate', { tabId: 7, reset: true });
check('emulate reset clears overrides and detaches debugger', emReset.ok && emReset.reset === true && !attachedTabs.has(7) && !dbgRefs.has(7) && !deviceEmu.has(7));
// Rollback on CDP error during initial attach
failNextCdpMethod = 'Emulation.setCPUThrottlingRate';
await checkRejects('emulate rolls back held session if initial CDP command fails', handle('emulate', { tabId: 7, cpuThrottling: 4 }), /simulated CDP failure/);
check('emulate rollback left no leaked debugger ref', !attachedTabs.has(7) && !dbgRefs.has(7) && !deviceEmu.has(7));
// onDetach cleanup
await handle('emulate', { tabId: 7, network: 'fast3g' });
onDetachListener({ tabId: 7 });
check('chrome.debugger.onDetach clears emulate state', !dbgRefs.has(7) && !deviceEmu.has(7));
await checkRejects('emulate with only width (missing height) rejects', handle('emulate', { tabId: 7, width: 390 }), /both width and height/);
await checkRejects('emulate with no overrides rejects', handle('emulate', { tabId: 7 }), /provide width\+height/);

console.log(`\n${passed} passed, ${fails.length} failed`);
process.exit(fails.length ? 1 : 0);
