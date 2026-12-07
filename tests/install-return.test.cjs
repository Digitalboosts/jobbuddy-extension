const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const id = 'obeaafndjmgcjkildmfkbbpjbbklfamp';
const flow = '72a5e58b-d883-4ee6-a7ca-018bad008d6d';
const target = `http://localhost:4028/onboarding?new=1&step=extension&install_flow=${flow}`;
function storeTab(returnTo = target, flowId = flow, extensionId = id) {
  const url = new URL(`https://chromewebstore.google.com/detail/jobbuddy/${extensionId}`);
  url.searchParams.set('jobbuddy_install_id', flowId);
  url.searchParams.set('jobbuddy_return_to', returnTo);
  return { id: 10, windowId: 2, active: true, url: url.href };
}
function harness({ stores = [storeTab()], originals = [{ id: 20, windowId: 3, url: target }], fail = '', saved = true } = {}) {
  const calls = [], listeners = {}, warnings = [];
  const state = saved ? { config: { existing: true }, jobs: [{ job_id: 'keep-me' }] } : {};
  const event = key => ({ addListener(fn) { listeners[key] = fn; } });
  function record(type, ...args) {
    calls.push([type, ...structuredClone(args)]);
    if (fail === type) throw new Error('Simulated browser failure');
  }
  let context;
  context = vm.createContext({
    URL, setTimeout, clearTimeout,
    console: { ...console, warn(...args) { warnings.push(args); } },
    importScripts(...paths) { for (const path of paths) vm.runInContext(fs.readFileSync(path, 'utf8'), context); },
    chrome: {
      runtime: { id, getManifest: () => JSON.parse(fs.readFileSync('manifest.json', 'utf8')), onInstalled: event('installed'), onMessage: event('internal'), onMessageExternal: event('external') },
      action: { onClicked: event('action') },
      storage: { local: { async get() { return structuredClone(state); }, async set(value) { Object.assign(state, structuredClone(value)); } } },
      tabs: {
        async query(query) { record('query', query); return query.url.includes('chromewebstore') ? stores : originals; },
        async update(tabId, options) { record('update', tabId, options); return originals.find(t => t.id === tabId); },
        async reload(tabId) { record('reload', tabId); },
        async create(options) { record('create', options); return { id: 30, windowId: options.windowId }; },
        async remove(tabId) { record('remove', tabId); }
      },
      windows: { async update(windowId, options) { record('focus', windowId, options); } }
    }
  });
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), context);
  return { calls, state, warnings, install: reason => listeners.installed({ reason: reason || 'install' }) };
}

test('fresh install reloads and focuses the original onboarding, then closes only its store tab', async () => {
  const h = harness(); await h.install();
  assert.deepEqual(h.calls.slice(2), [['update', 20, { active: true }], ['reload', 20], ['focus', 3, { focused: true }], ['remove', 10]]);
  assert.deepEqual(h.state, { config: { existing: true }, jobs: [{ job_id: 'keep-me' }] });
});
test('closed original is replaced in the store window before closing the store', async () => {
  const h = harness({ originals: [], saved: false }); await h.install();
  assert.deepEqual(h.calls.slice(2), [['create', { url: target, active: true, windowId: 2 }], ['focus', 2, { focused: true }], ['remove', 10]]);
  assert.equal(h.state.runState.status, 'idle');
});
test('if the user moved back, navigate the same tab to the saved extension step', async () => {
  const h = harness({ originals: [{ id: 20, windowId: 3, url: target.replace('step=extension', 'step=preferences') }] });
  await h.install();
  assert.deepEqual(h.calls[2], ['update', 20, { active: true, url: target }]);
  assert.equal(h.calls.some(c => c[0] === 'reload'), false);
});
test('update events keep browser tabs and stored configuration untouched', async () => {
  const h = harness(); await h.install('update'); assert.deepEqual(h.calls, []);
  assert.equal(h.state.config.existing, true);
});
test('select only a marked store tab belonging to this extension', async () => {
  const unrelated = { ...storeTab(), id: 12, url: `https://chromewebstore.google.com/detail/${id}` };
  const h = harness({ stores: [unrelated, { ...storeTab(target, flow, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), id: 13 }, storeTab()] });
  await h.install(); assert.deepEqual(h.calls.filter(c => c[0] === 'remove'), [['remove', 10]]);
});
test('store URL without markers still returns to the waiting onboarding tab and closes the store', async () => {
  const stripped = { ...storeTab(), url: `https://chromewebstore.google.com/detail/jobbuddy/${id}?hl=en` };
  const h = harness({ stores: [stripped] }); await h.install();
  assert.deepEqual(h.calls.filter(c => c[0] !== 'query'), [['update', 20, { active: true }], ['reload', 20], ['focus', 3, { focused: true }], ['remove', 10]]);
});
test('store URL without markers is left alone when no onboarding tab is waiting', async () => {
  const stripped = { ...storeTab(), url: `https://chromewebstore.google.com/detail/jobbuddy/${id}` };
  const h = harness({ stores: [stripped], originals: [{ id: 20, windowId: 3, url: 'http://localhost:4028/onboarding?new=1&step=extension' }] });
  await h.install(); assert.equal(h.calls.some(c => c[0] !== 'query'), false);
});
test('store tabs of other extensions are never closed by the fallback', async () => {
  const other = { ...storeTab(), url: 'https://chromewebstore.google.com/detail/x/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };
  const h = harness({ stores: [other] }); await h.install();
  assert.equal(h.calls.some(c => c[0] === 'remove'), false);
  assert.deepEqual(h.calls.find(c => c[0] === 'reload'), ['reload', 20]);
});
for (const [name, url, nonce] of [
  ['untrusted origin', target.replace('localhost:4028', 'evil.example')],
  ['deceptive host', target.replace('localhost:4028', 'localhost.evil.example:4028')],
  ['wrong local port', target.replace(':4028', ':9999')],
  ['wrong path', target.replace('/onboarding', '/dashboard')],
  ['missing saved-profile flag', target.replace('new=1&', '')],
  ['wrong step', target.replace('step=extension', 'step=preferences')],
  ['credentials', target.replace('http://localhost', 'http://user:pass@localhost')],
  ['nonce mismatch', target, 'e6f4c061-6e81-48d7-afed-715d21d4cbd2'],
  ['invalid nonce', target, 'not-a-uuid']
]) {
  test(`ignore ${name} without opening, focusing or closing tabs`, async () => {
    const h = harness({ stores: [storeTab(url, nonce)] }); await h.install();
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0][0], 'query');
  });
}
for (const fail of ['update', 'reload', 'focus', 'create']) {
  test(`do not close the store when ${fail} fails`, async () => {
    const h = harness({ fail, ...(fail === 'create' ? { originals: [] } : {}) }); await h.install();
    assert.equal(h.calls.some(c => c[0] === 'remove'), false); assert.equal(h.warnings.length, 1);
  });
}
