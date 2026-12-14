const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

// Load background.js (with its real shared.js, for buildSearchUrl) in a bare worker-like context,
// so we can reach the platform adapter registry and assert automated collection would open the
// right board per platform. background.js registers chrome listeners at load, hence the stubs.
function loadBackground() {
  const noopEvent = { addListener() {} };
  let context;
  context = vm.createContext({
    URL, setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
    importScripts(...paths) { for (const path of paths) vm.runInContext(fs.readFileSync(path, 'utf8'), context); },
    chrome: {
      runtime: { id: 'test', getManifest: () => ({ version: 'test' }), onInstalled: noopEvent, onMessage: noopEvent, onMessageExternal: noopEvent },
      action: { onClicked: noopEvent },
      storage: { local: { async get() { return {}; }, async set() {} } },
      tabs: {},
    },
  });
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), context);
  return (code) => vm.runInContext(code, context);
}

test('the registry resolves a platform to its adapter, defaulting to LinkedIn', () => {
  const run = loadBackground();
  assert.equal(run('getAdapter("linkedin").id'), 'linkedin');
  assert.equal(run('getAdapter("indeed").id'), 'indeed');
  assert.equal(run('getAdapter(undefined).id'), 'linkedin');
  assert.equal(run('getAdapter("monster")'), null);
});

test('each adapter builds a search URL on its own job board', () => {
  const run = loadBackground();
  const linkedin = run('getAdapter("linkedin").searchUrl({ term: "Python Developer", location: "India" })');
  assert.match(linkedin, /^https:\/\/www\.linkedin\.com\/jobs\/search\//);
  assert.match(linkedin, /keywords=Python\+Developer/);

  const indeed = run('getAdapter("indeed").searchUrl({ term: "Python Developer", location: "India" })');
  assert.equal(indeed, 'https://www.indeed.com/jobs?q=Python+Developer&l=India');
});
