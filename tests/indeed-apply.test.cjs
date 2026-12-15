const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

// smartapply.indeed.com is a single-page wizard (verified against saved steps on 2026-12-14):
// one /beta/indeedapply/applyform route whose body swaps per step. The primary action is a
// "Continue" button (its data-testid is hashed per job, so matched by text), the review step has a
// stable [data-testid="submit-application-button"], and success shows an <h1> "Your application
// has been submitted!". This harness models that SPA: clicking Continue/Submit swaps the step.
function harness(steps, { allowSubmit = false, href = 'https://smartapply.indeed.com/beta/indeedapply/applyform?jk=d146c03b583f487c', answer, answers, profile } = {}) {
  const dom = new JSDOM('<main></main>');
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });

  let index = 0;
  const render = () => {
    document.querySelector('main').innerHTML = steps[index].html;
    // A "continue" step advances on Continue; a "question" step blocks (validation) unless its
    // radio is now checked (requiresRadio), modelling Indeed only advancing once answered.
    const cont = [...document.querySelectorAll('button')].find((b) => /^continue$/i.test(b.textContent.trim()));
    if (cont && steps[index].advances !== false) {
      cont.addEventListener('click', () => {
        if (steps[index].requiresRadio && !document.querySelector('input[type=radio]:checked')) return;
        index += 1; render();
      });
    }
    const submit = document.querySelector('[data-testid="submit-application-button"]');
    if (submit) submit.addEventListener('click', () => { index += 1; render(); });
  };
  render();

  const states = [];
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, URL, document, window: dom.window, setTimeout, clearTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    location: { href },
    chrome: { runtime: {
      sendMessage: async (message) => {
        if (message.type === 'APPLICATION_STATE') { states.push(message.state.status); return undefined; }
        if (message.type === 'ANSWER_APPLICATION_QUESTIONS') return answer;
        return undefined;
      },
      onMessage: { addListener() {} },
      getManifest: () => ({ version: 'test' }),
    } },
  });
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content-indeed.js', 'utf8'), context);
  const payload = JSON.stringify({ type: 'APPLY_JOB', job: { job_id: 'd146c03b583f487c' }, allowSubmit, answers, profile });
  return { states, run: () => vm.runInContext(`runIndeedApply(${payload})`, context), raw: (code) => vm.runInContext(code, context) };
}

const CONTACT = { html: '<h1>Add your contact information</h1><input type="text" value="Avnish"/><button type="button">Continue</button>' };
const RESUME = { html: '<legend>Choose a resume</legend><input type="radio" checked/><button data-testid="continue-button" type="button">Continue</button>' };
const QUESTION = { advances: false, html: '<legend>Are you authorized to work?</legend><input type="radio" role="radio"/><input type="radio" role="radio"/><button type="button">Continue</button>' };
// A screening question that advances once a radio is selected (as the real form does after an answer).
const ANSWERABLE_Q = { requiresRadio: true, html:
  '<fieldset><legend>Are you authorized to work in India?</legend>' +
  '<input type="radio" name="wa" value="yes" id="wa-y"/><label for="wa-y">Yes</label>' +
  '<input type="radio" name="wa" value="no" id="wa-n"/><label for="wa-n">No</label></fieldset>' +
  '<button type="button">Continue</button>' };
const REVIEW = { html: '<h1>Review your application</h1><button data-testid="submit-application-button" type="submit">Submit</button>' };
const SUCCESS = { html: '<h1>Your application has been submitted!</h1>' };

test('walks pre-filled steps and stops at review without submitting by default (safety)', async () => {
  const { states, run } = harness([CONTACT, RESUME, REVIEW, SUCCESS], { allowSubmit: false });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'manual');
  assert.equal(result.needsUser, true);
  assert.match(result.reason, /review step/i);
  // It never reached a "submitted" state.
  assert.ok(!states.includes('submitted'));
  assert.ok(!states.includes('submitting'));
});

test('submits on the review step when allowSubmit is enabled, and confirms success', async () => {
  const { states, run } = harness([CONTACT, RESUME, REVIEW, SUCCESS], { allowSubmit: true });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
  assert.ok(states.includes('submitting'));
  assert.equal(states.at(-1), 'submitted');
});

test('stops for the user on a screening question it will not guess', async () => {
  const { run } = harness([CONTACT, QUESTION, REVIEW], { allowSubmit: true });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'manual');
  assert.match(result.reason, /needs an answer|screening question/i);
});

test('pageJobId reads the job key from a smartapply URL, even when url-encoded', () => {
  const { raw } = harness([REVIEW], {
    href: 'https://smartapply.indeed.com/beta/indeedapply/applyform?continue=%2Fviewjob%3Fjk%3Dd146c03b583f487c',
  });
  assert.equal(raw('ContentAdapter.pageJobId()'), 'd146c03b583f487c');
});

test('answers a screening question from the backend answer-bank, then advances and submits', async () => {
  const { states, run } = harness([CONTACT, ANSWERABLE_Q, REVIEW, SUCCESS], {
    allowSubmit: true,
    answer: { ok: true, answers: {}, list: [{ answer: 'Yes' }] },
  });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
  assert.ok(states.includes('filling'));
});

test('uses a pre-seeded answer without calling the backend', async () => {
  let backendCalls = 0;
  const { run } = harness([ANSWERABLE_Q, REVIEW, SUCCESS], {
    allowSubmit: true,
    answers: { 'Are you authorized to work in India?': 'Yes' },
    // If the backend were called it would return nothing, so reaching SUBMITTED proves the seed was used.
    answer: (backendCalls++, undefined),
  });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
});

// --- dismissInterstitials safety: it must never click the apply wizard's own controls ----------
function dismissContext(bodyHtml) {
  const dom = new JSDOM(`<main>${bodyHtml}</main>`);
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  const clicks = [];
  [...document.querySelectorAll('button')].forEach((b) =>
    b.addEventListener('click', () => clicks.push(b.textContent.trim())));
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, URL, document, window: dom.window, setTimeout, clearTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    location: { href: 'https://smartapply.indeed.com/beta/indeedapply/applyform' },
    chrome: { runtime: { sendMessage: async () => {}, onMessage: { addListener() {} }, getManifest: () => ({ version: 'test' }) } },
  });
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content-indeed.js', 'utf8'), context);
  const dismissed = vm.runInContext('dismissInterstitials()', context);
  return { dismissed, clicks };
}

test('dismissInterstitials ignores a bare-page Continue button (never pre-advances the walker)', () => {
  const { dismissed, clicks } = dismissContext('<h1>Add your contact information</h1><button type="button">Continue</button>');
  assert.equal(dismissed, false);
  assert.deepEqual(clicks, []);
});

test('dismissInterstitials clicks Accept Terms inside a modal, but not a Continue outside it', () => {
  const { dismissed, clicks } = dismissContext(
    '<div role="dialog" aria-modal="true"><h2>Updates to our Terms of Service</h2><button type="button">Accept Terms</button></div>' +
    '<button type="button">Continue</button>');
  assert.equal(dismissed, true);
  assert.deepEqual(clicks, ['Accept Terms']);
});

test('selects the first resume on a resume step with none pre-selected, then advances and submits', async () => {
  const RESUME_UNPICKED = { requiresRadio: true, html:
    '<fieldset><legend>Choose a resume</legend>' +
    '<input type="radio" name="res" value="r1" id="res-1"/><label for="res-1">Avnish_CV.pdf</label>' +
    '<input type="radio" name="res" value="r2" id="res-2"/><label for="res-2">Avnish_2024.pdf</label></fieldset>' +
    '<button type="button">Continue</button>' };
  const { run } = harness([RESUME_UNPICKED, REVIEW, SUCCESS], { allowSubmit: true });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
});
