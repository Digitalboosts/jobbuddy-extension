const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function harness(document = {}) {
  const context = vm.createContext({
    console: { log() {}, error() {} }, document,
    location: { href: 'https://www.linkedin.com/jobs/view/4468567721/' },
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    chrome: { runtime: { sendMessage: async () => ({}), onMessage: { addListener() {} } } },
    setTimeout, clearTimeout
  });
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  return { context, run: code => vm.runInContext(code, context) };
}
function element(overrides = {}) {
  return {
    innerText: '', textContent: '', disabled: false,
    getBoundingClientRect: () => ({ width: 100, height: 40 }),
    getAttribute: () => null, hasAttribute: () => false,
    matches: () => false, closest: () => null, querySelector: () => null,
    ...overrides
  };
}

test('ignores Easy Apply filter and selects actual application CTA', () => {
  const filter = element({ innerText: 'Easy Apply', hasAttribute: name => name === 'aria-pressed' });
  const cta = element({ innerText: 'Easy Apply', matches: () => true });
  const doc = { querySelector: () => null, querySelectorAll: () => [filter, cta] };
  const { run } = harness(doc);
  assert.equal(run('findEasyApplyButton()'), cta);
});

test('detects application dialog by accessible title and retains footer container', () => {
  const dialog = element({ getAttribute: name => name === 'aria-labelledby' ? 'apply-title' : null });
  const doc = {
    querySelectorAll: selector => selector.includes('dialog') ? [dialog] : [],
    getElementById: () => ({ textContent: 'Apply to Example' })
  };
  assert.equal(harness(doc).run('findApplyModal()'), dialog);
});

test('recognizes known application structure without relying on English body text', () => {
  const dialog = element({ querySelector: () => ({}) });
  const doc = { querySelectorAll: selector => selector.includes('dialog') ? [dialog] : [] };
  assert.equal(harness(doc).run('findApplyModal()'), dialog);
});

test('does not mistake an unrelated Next dialog for an application form', () => {
  const dialog = element({ innerText: 'Next: Set up notifications' });
  const doc = {
    querySelectorAll: selector => selector.includes('dialog') ? [dialog] : [],
    getElementById: () => null
  };
  assert.equal(harness(doc).run('findApplyModal()'), null);
});

test('reacquires the CTA after a click fails during page hydration', async () => {
  const { context, run } = harness();
  const clicks = [];
  context.buttons = [
    { id: 'old', tagName: 'BUTTON', innerText: 'Easy Apply', isConnected: true, focus() {} },
    { id: 'new', tagName: 'BUTTON', innerText: 'Easy Apply', isConnected: true, focus() {} }
  ];
  context.clicks = clicks;
  context.opened = { id: 'application-dialog' };
  await run(`
    findApplyModal = () => null;
    waitForEasyApplyButton = async () => buttons.shift();
    clickElement = button => clicks.push(button.id);
    waitForApplyModal = async () => clicks.length === 2 ? opened : null;
  `);
  assert.equal(await run('openEasyApplyForm()'), context.opened);
  assert.deepEqual(clicks, ['old', 'new']);
});

test('Stop interrupts opening before any click', async () => {
  const { run } = harness();
  run('findApplyModal = () => null; stopRequested = true;');
  await assert.rejects(run('openEasyApplyForm()'), /stopped by user/);
});

test('detects question-first dialog even when Next is initially disabled', () => {
  const next = element({ innerText: 'Next', disabled: true });
  const dialog = element({
    innerText: 'Additional questions\nHow many years of experience?\nNext',
    querySelector: selector => selector.startsWith('input:') ? {} : null,
    querySelectorAll: () => [next]
  });
  const doc = {
    querySelectorAll: selector => selector.includes('dialog') ? [dialog] : [],
    getElementById: () => null
  };
  assert.equal(harness(doc).run('findApplyModal()'), dialog);
});
