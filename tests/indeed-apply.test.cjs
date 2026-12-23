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
function harness(steps, { allowSubmit = false, href = 'https://smartapply.indeed.com/beta/indeedapply/applyform?jk=d146c03b583f487c', answer, answers, profile, backendResume } = {}) {
  const dom = new JSDOM('<main></main>');
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });

  // A step may carry its own href (e.g. a viewjob page, an /onboarding step, then smartapply), so
  // the harness updates location on navigation — the content script reads location.href to tell
  // which flow it's in. location is a shared object the vm context also sees by reference.
  const loc = { href };

  let index = 0;
  const advance = () => { index += 1; render(); };
  const paint = (html) => {
    document.querySelector('main').innerHTML = html;
    // A "continue" step advances on Continue; a "question" step blocks (validation) unless its
    // radio is now checked (requiresRadio), modelling Indeed only advancing once answered.
    const cont = [...document.querySelectorAll('button')].find((b) => /^continue$/i.test(b.textContent.trim()));
    if (cont && steps[index].advances !== false) {
      cont.addEventListener('click', () => {
        if (steps[index].requiresRadio && !document.querySelector('input[type=radio]:checked')) return;
        // A checkbox-gated step (e.g. a work-authorization box) only advances once it's ticked.
        if (steps[index].requiresCheckbox && !document.querySelector('input[type=checkbox]:checked')) return;
        advance();
      });
    }
    // The viewjob "Update resume to apply" action and the onboarding "Continue with this resume"
    // button both advance to the next step (modelling Indeed's navigation into/through onboarding).
    [...document.querySelectorAll('button, a[role=button], a')]
      .filter((b) => /update resume to apply|continue with (this|my).*resume/i.test(b.textContent.trim()))
      .forEach((b) => b.addEventListener('click', advance));
    // The last pre-review step's primary button reads "Review your application"; like Continue it
    // advances, but a requiresConsent step only advances once its required checkbox is ticked.
    const review = [...document.querySelectorAll('button')].find((b) => /^review your application$/i.test(b.textContent.trim()));
    if (review && steps[index].advances !== false) {
      review.addEventListener('click', () => {
        if (steps[index].requiresConsent && !document.querySelector('input[type=checkbox][required]:checked')) return;
        advance();
      });
    }
    // The real review step's Submit button is usually [data-testid=submit-application-button], but
    // some layouts drop the testid and the button only reads "Submit your application".
    const submit = document.querySelector('[data-testid="submit-application-button"]')
      || [...document.querySelectorAll('button')].find((b) => /^submit\b.*\bapplication\b/i.test(b.textContent.trim()));
    if (submit) submit.addEventListener('click', advance);
  };
  const render = () => {
    if (steps[index].href) loc.href = steps[index].href;
    // appearsAfter models the iframe-heavy review module that renders its primary button late: the
    // step shows a spinner first, then paints its real content after the given delay (ms).
    if (steps[index].appearsAfter) {
      document.querySelector('main').innerHTML = '<p>Loading…</p>';
      setTimeout(() => paint(steps[index].html), steps[index].appearsAfter);
    } else {
      paint(steps[index].html);
    }
  };
  render();

  const states = [];
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, URL, document, window: dom.window, setTimeout, clearTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    location: loc,
    chrome: { runtime: {
      sendMessage: async (message) => {
        if (message.type === 'APPLICATION_STATE') { states.push(message.state.status); return undefined; }
        if (message.type === 'ANSWER_APPLICATION_QUESTIONS') return answer;
        if (message.type === 'GET_BACKEND_RESUME') return backendResume;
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

test('recognises a review step whose Submit button has no testid (text only), and submits', async () => {
  // Matches the live layout where the button only reads "Submit your application" (no stable testid).
  const REVIEW_TEXT = { html: '<h1>Review the contents of this job</h1><button type="submit">Submit your application</button>' };
  const { states, run } = harness([CONTACT, REVIEW_TEXT, SUCCESS], { allowSubmit: true });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
  assert.ok(states.includes('submitting'), 'should reach the submitting state, not hand back as manual');
});

test('waits for a review step whose Submit button renders late, instead of giving up', async () => {
  // The real review-module is iframe-heavy and paints its Submit button a beat after navigation.
  // The walker must not report "no Continue button" on the first miss — it must wait and submit.
  const REVIEW_LATE = { appearsAfter: 1500, html: REVIEW.html };
  const { states, run } = harness([CONTACT, REVIEW_LATE, SUCCESS], { allowSubmit: true });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
  assert.ok(!states.includes('manual'), 'should never hand back as manual when the button just rendered late');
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

test('names the exact question in the hand-back when the backend cannot answer it', async () => {
  // A properly labelled screening question whose backend answer comes back empty: the walker must
  // name the question it got stuck on, so the user (and the answer-bank) know what to fix.
  const { run } = harness([CONTACT, ANSWERABLE_Q, REVIEW], {
    allowSubmit: true,
    answer: { ok: true, answers: {}, list: [] }, // backend returned nothing usable
  });
  const result = await run();
  assert.equal(result.status, 'manual');
  assert.match(result.reason, /Couldn't answer:/);
  assert.match(result.reason, /Are you authorized to work in India\?/);
});

// A checkbox screening question (work authorization) — currently the most common step that used to
// stall with "a question the bot couldn't read", because checkboxes weren't collected as questions.
const WORK_AUTH_CHECK = { requiresCheckbox: true, html:
  '<h1>Eligibility questions from the employer</h1>' +
  '<label><input type="checkbox"/> I am authorized to work in the United States</label>' +
  '<button type="button">Continue</button>' };

test('ticks a work-authorization checkbox question from the backend answer and advances', async () => {
  const { states, run } = harness([CONTACT, WORK_AUTH_CHECK, REVIEW, SUCCESS], {
    allowSubmit: true,
    answer: { ok: true, answers: {}, list: [{ answer: 'Yes' }] },
  });
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
  assert.ok(states.includes('filling'));
});

test('finds a screening question rendered inside an open shadow root', () => {
  const { raw } = harness([{ html: '<h1>Questions from the employer</h1><div id="host"></div><button type="button">Continue</button>' }], {});
  raw(`(() => {
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<fieldset><legend>Do you have an active security clearance?</legend>' +
      '<input type="radio" name="sc" value="yes" id="sc-y"/><label for="sc-y">Yes</label>' +
      '<input type="radio" name="sc" value="no" id="sc-n"/><label for="sc-n">No</label></fieldset>';
  })()`);
  const found = raw('indeedStepQuestions().map((q) => q.label)');
  assert.ok(
    found.some((l) => /security clearance/i.test(l)),
    'a question inside an open shadow root must be collected'
  );
});

test('never collects an optional data-sharing checkbox as a question', () => {
  const SHARE = { html:
    '<h1>Review your application</h1>' +
    '<div><strong>Share these answers with Indeed</strong><p>I consent to sharing…</p><input type="checkbox"/></div>' +
    '<button type="button">Continue</button>' };
  const { raw } = harness([SHARE], {});
  assert.equal(raw('indeedStepQuestions().length'), 0);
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

// The "Voluntary self identification" step (seen live at 86%): a required "Agree" consent to the
// recruiting company's privacy notice, two OPTIONAL data-sharing toggles, and a primary button that
// reads "Review your application" (not "Continue"). The bot must tick only the required consent and
// advance — never enabling the sharing opt-ins.
const SELF_ID = { requiresConsent: true, html:
  '<h1>Voluntary self identification questions from the employer</h1>' +
  '<p>…refer to the recruiting company’s privacy notice. *</p>' +
  '<label><input type="checkbox" required/> Agree</label>' +
  '<div><strong>Save my answers for pre-filling</strong><p>I consent to Indeed saving my self-identification answers…</p><input type="checkbox"/></div>' +
  '<div><strong>Share these answers with Indeed</strong><p>I consent to sharing voluntary self-identification data…</p><input type="checkbox"/></div>' +
  '<button type="button">Review your application</button>' };

test('ticks the required "Agree" consent and advances past the self-identification step via "Review your application"', async () => {
  const { states, run, raw } = harness([SELF_ID, REVIEW, SUCCESS], { allowSubmit: true });
  const clicks = [];
  raw('document').querySelectorAll('input[type=checkbox]').forEach((c) =>
    c.addEventListener('click', () => clicks.push((c.closest('label, div')?.textContent || '').trim())));
  const result = await run();
  assert.equal(result.ok, true, 'should advance through self-id into review and submit, not hand back');
  assert.equal(result.status, 'submitted');
  assert.ok(states.includes('filling'));
  // The required consent was ticked…
  assert.ok(clicks.some((c) => /^Agree/.test(c)), 'should tick the required Agree consent');
  // …but neither optional data-sharing opt-in was enabled.
  assert.ok(!clicks.some((c) => /Save my answers|Share these answers/.test(c)), 'must not enable the sharing opt-ins');
});

test('does not enable a sharing opt-in even when no required consent is present', async () => {
  // A step with only the optional sharing toggles (no required Agree) must leave them untouched.
  const SHARING_ONLY = { html:
    '<h1>Voluntary self identification</h1>' +
    '<div><strong>Share these answers with Indeed</strong><input type="checkbox"/></div>' +
    '<button type="button">Review your application</button>' };
  const { run, raw } = harness([SHARING_ONLY, REVIEW, SUCCESS], { allowSubmit: true });
  const clicks = [];
  raw('document').querySelectorAll('input[type=checkbox]').forEach((c) =>
    c.addEventListener('click', () => clicks.push('toggled')));
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'submitted');
  assert.deepEqual(clicks, [], 'no checkbox should be toggled');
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

// When this job has a tailored resume, the review step shows an already-selected resume and a "Use
// a different resume" button that reveals a file input; the bot must click it and upload the
// tailored resume, overriding Indeed's stored one. (Regression: it used to pass through the
// pre-selected resume and apply with the old one.)
const TAILORED_FILE = { name: 'tailored-resume.pdf', type: 'application/pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjc=' };
const RESUME_ON_FILE = {
  html:
    '<fieldset><legend>Review your resume</legend><p>Avnish_Kumar_Resume.pdf</p>' +
    '<button type="button" id="use-different">Use a different resume</button></fieldset>' +
    '<button data-testid="continue-button" type="button">Continue</button>',
};

test('uploads the tailored resume over the one already on file via "Use a different resume"', async () => {
  const { raw } = harness([RESUME_ON_FILE], { backendResume: { ok: true, tailored: true, file: TAILORED_FILE } });
  // Record uploads instead of exercising jsdom's partial DataTransfer/FileList; the behaviour under
  // test is "reveal the hidden input and upload the tailored file", not the file-attach mechanics.
  const uploaded = [];
  raw('setFileInput = (input, file) => { uploaded.push({ id: input.id, name: file.name }); return true; };');
  raw('uploaded = [];');
  // Clicking "Use a different resume" reveals the resume file input.
  raw(`document.getElementById('use-different').addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file'; input.id = 'tailored-input';
    input.setAttribute('aria-label', 'Upload resume'); document.querySelector('fieldset').appendChild(input);
  });`);
  const handled = await raw('handleResumeStep()');
  assert.equal(handled, true);
  // JSON-compare: arrays built inside the vm realm aren't reference-equal to this realm's.
  assert.equal(raw('JSON.stringify(uploaded)'), JSON.stringify([{ id: 'tailored-input', name: 'tailored-resume.pdf' }]));
});

// Without a tailored resume, the default "Get Started" resume must still be forced over whatever
// Indeed has stored — unless the exact same file is already on file (then don't re-upload it).
const GET_STARTED_FILE = { name: 'Get_Started_Resume.pdf', type: 'application/pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjc=' };

test('without a tailored resume, forces the Get Started resume over Indeed\'s different stored one', async () => {
  // RESUME_ON_FILE shows "Avnish_Kumar_Resume.pdf" — a different file from the Get Started resume.
  const { raw } = harness([RESUME_ON_FILE], { backendResume: { ok: true, file: GET_STARTED_FILE } });
  const uploaded = [];
  raw('setFileInput = (input, file) => { uploaded.push({ id: input.id, name: file.name }); return true; };');
  raw('uploaded = [];');
  raw(`document.getElementById('use-different').addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file'; input.id = 'get-started-input';
    input.setAttribute('aria-label', 'Upload resume'); document.querySelector('fieldset').appendChild(input);
  });`);
  const handled = await raw('handleResumeStep()');
  assert.equal(handled, true);
  assert.equal(raw('JSON.stringify(uploaded)'), JSON.stringify([{ id: 'get-started-input', name: 'Get_Started_Resume.pdf' }]));
});

test('without a tailored resume, keeps the Get Started resume Indeed already has on file (no re-upload)', async () => {
  // The resume already shown on the step IS the Get Started resume (same filename) → leave it as-is.
  const SAME_ON_FILE = {
    html:
      '<fieldset><legend>Review your resume</legend><p>Get_Started_Resume.pdf</p>' +
      '<button type="button" id="use-different">Use a different resume</button></fieldset>' +
      '<button data-testid="continue-button" type="button">Continue</button>',
  };
  const { raw } = harness([SAME_ON_FILE], { backendResume: { ok: true, file: GET_STARTED_FILE } });
  const clicks = [];
  raw(`document.getElementById('use-different').addEventListener('click', () => clicks.push('different'));`);
  raw('clicks = [];');
  raw('setFileInput = () => { throw new Error("must not re-upload a resume already on file"); };');
  const handled = await raw('handleResumeStep()');
  // Already the right file → handled (kept) without clicking "Use a different resume" or uploading.
  assert.equal(handled, true);
  assert.equal(raw('clicks.length'), 0);
});

// On a viewjob page (not smartapply), some jobs show an apply action the bot can't drive
// end-to-end. It must hand back with a clear, specific reason — not a silent/misleading failure.
const VIEWJOB = 'https://www.indeed.com/viewjob?jk=d146c03b583f487c';
const ONBOARDING = 'https://www.indeed.com/onboarding/rich-profile-relevant-experience?fromjk=d146c03b583f487c';
const SMARTAPPLY = 'https://smartapply.indeed.com/beta/indeedapply/applyform?jk=d146c03b583f487c';

// "Update resume to apply" is the entry into Indeed's rich-profile onboarding; the resume-confirm
// step ("Is this your current resume?") is the one onboarding step the bot can clear on its own.
const UPDATE_RESUME_VIEWJOB = {
  href: VIEWJOB,
  html: '<h2>Front-end Developer</h2><a role="button" href="/onboarding/rich-profile">Update resume to apply</a>',
};
const ONBOARDING_RESUME = {
  href: ONBOARDING,
  html: '<h1>Is this your current resume?</h1>' +
    '<button type="button">Upload new resume</button>' +
    '<a role="button" href="https://acme.example">Continue to company site</a>' +
    '<button type="button">Continue with this resume</button>',
};

test('an "Update resume to apply" job enters onboarding, clears the resume step, and continues into smartapply', async () => {
  const { states, run } = harness(
    [UPDATE_RESUME_VIEWJOB, ONBOARDING_RESUME, { href: SMARTAPPLY, ...CONTACT }, REVIEW, SUCCESS],
    { allowSubmit: true, href: VIEWJOB });
  const result = await run();
  assert.equal(result.ok, true, 'should drive through onboarding into smartapply, not hand back');
  assert.equal(result.status, 'submitted');
  // It never stopped as a "can't be auto-applied" manual hand-back.
  assert.ok(!states.includes('manual'), 'should not hand the job back as manual');
});

test('clicks "Continue with this resume" on the onboarding resume step, never "Continue to company site"', async () => {
  const clicked = [];
  const { run, raw } = harness([ONBOARDING_RESUME, { href: SMARTAPPLY, ...CONTACT }, REVIEW, SUCCESS], {
    allowSubmit: true, href: ONBOARDING,
  });
  raw('document').querySelectorAll('button, a[role=button]').forEach((b) =>
    b.addEventListener('click', () => clicked.push(b.textContent.trim())));
  await run();
  assert.ok(clicked.includes('Continue with this resume'));
  assert.ok(!clicked.includes('Continue to company site'), 'must not click the off-site button');
  assert.ok(!clicked.includes('Upload new resume'), 'must not click the upload button');
});

test('hands back an onboarding step that needs the member\'s own input (nothing guessed)', async () => {
  const ONBOARDING_EXPERIENCE = {
    href: ONBOARDING,
    html: '<h1>Add your relevant work experience</h1><input type="text"/><button type="button">Continue</button>',
  };
  const { run } = harness([ONBOARDING_EXPERIENCE], { href: ONBOARDING });
  const result = await run();
  assert.equal(result.ok, false);
  assert.equal(result.needsUser, true);
  assert.match(result.reason, /Indeed profile|finish your Indeed/i);
});

test('pageJobId reads the job key from the fromjk param on an onboarding page', () => {
  const { raw } = harness([ONBOARDING_RESUME], { href: ONBOARDING });
  assert.equal(raw('ContentAdapter.pageJobId()'), 'd146c03b583f487c');
});

test('names the case for an "Apply on company site" job', async () => {
  const COMPANY_SITE = { html: '<h2>Backend Engineer</h2><a role="button" href="https://acme.example/jobs">Apply on company site</a>' };
  const { run } = harness([COMPANY_SITE], { href: VIEWJOB });
  const result = await run();
  assert.equal(result.ok, false);
  assert.match(result.reason, /company site/);
});

test('falls back to a generic reason when no apply action is recognised at all', async () => {
  const NO_BUTTON = { html: '<h2>Data Scientist</h2><p>This listing has expired.</p>' };
  const { run } = harness([NO_BUTTON], { href: VIEWJOB });
  const result = await run();
  assert.equal(result.ok, false);
  assert.match(result.reason, /Couldn't find Indeed's Apply button/);
});
