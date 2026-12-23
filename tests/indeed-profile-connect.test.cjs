const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

// Loads background.js in a worker-like context (it registers chrome listeners at load, hence the
// stubs). `chromeOverrides` lets a test supply its own tabs/windows mocks for the connect flow.
function loadBackground(chromeOverrides = {}) {
  const noopEvent = { addListener() {} };
  let context;
  context = vm.createContext({
    URL,
    setTimeout,
    clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    importScripts(...paths) {
      for (const path of paths) vm.runInContext(fs.readFileSync(path, 'utf8'), context);
    },
    chrome: {
      runtime: {
        id: 'test',
        getManifest: () => ({ version: 'test' }),
        onInstalled: noopEvent,
        onMessage: noopEvent,
        onMessageExternal: noopEvent,
      },
      action: { onClicked: noopEvent },
      storage: { local: { async get() { return {}; }, async set() {} } },
      tabs: {},
      windows: {},
      ...chromeOverrides,
    },
  });
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), context);
  return context;
}

test('Indeed adapter now supports profile connect (not "not supported yet")', () => {
  const ctx = loadBackground();
  const run = (code) => vm.runInContext(code, ctx);
  // The connect config exists, and the profile link is not derivable from the tab URL alone.
  assert.equal(run('Boolean(getAdapter("indeed").profileConnect)'), true);
  assert.equal(run('getAdapter("indeed").profileConnect.startUrl'), 'https://profile.indeed.com/');
  assert.equal(run('getAdapter("indeed").profileConnect.profileUrl("https://profile.indeed.com/")'), null);
});

test('Indeed URL helpers tell the profile page from the sign-in wall', () => {
  const ctx = loadBackground();
  const run = (code) => vm.runInContext(code, ctx);
  assert.equal(run('indeedOnProfilePage("https://profile.indeed.com/")'), true);
  assert.equal(run('indeedOnProfilePage("https://www.indeed.com/jobs")'), false);
  assert.equal(run('indeedSignedOut("https://secure.indeed.com/auth/page")'), true);
  assert.equal(run('indeedSignedOut("https://secure.indeed.com/account/login")'), true);
  assert.equal(run('indeedSignedOut("https://profile.indeed.com/")'), false);
});

test('connecting Indeed reads the profile link the content script returns', async () => {
  const sent = [];
  const ctx = loadBackground({
    tabs: {
      async create() { return { id: 7, windowId: 2, index: 3 }; },
      async get(id) { return { id, url: 'https://profile.indeed.com/' }; },
      async sendMessage(id, msg) {
        sent.push({ id, msg });
        return { ok: true, profileUrl: 'https://profile.indeed.com/p/abc123' };
      },
      async remove() {},
      async update() {},
    },
    windows: { async update() {} },
  });
  const result = await vm.runInContext(
    'connectProfile(getAdapter("indeed"), { id: 1, windowId: 2, index: 3 }, 5000)',
    ctx
  );
  // Compare field-by-field: `result` is built in the vm realm, so its prototype differs from a
  // plain object here and deepStrictEqual would reject it.
  assert.equal(result.ok, true);
  assert.equal(result.platform, 'indeed');
  assert.equal(result.signedIn, true);
  assert.equal(result.profileUrl, 'https://profile.indeed.com/p/abc123');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 7);
  assert.equal(sent[0].msg.type, 'READ_PROFILE');
});

test('connecting Indeed reports signed-out at the auth wall without reading the DOM', async () => {
  let sendMessageCalled = false;
  const ctx = loadBackground({
    tabs: {
      async create() { return { id: 7, windowId: 2, index: 3 }; },
      async get(id) { return { id, url: 'https://secure.indeed.com/account/login' }; },
      async sendMessage() { sendMessageCalled = true; return { ok: false }; },
      async remove() {},
      async update() {},
    },
    windows: { async update() {} },
  });
  const result = await vm.runInContext(
    'connectProfile(getAdapter("indeed"), { id: 1, windowId: 2, index: 3 }, 5000)',
    ctx
  );
  assert.equal(result.ok, true);
  assert.equal(result.signedIn, false);
  assert.equal(sendMessageCalled, false);
});
