// End to end: a simulated LinkedIn Easy Apply dialog in jsdom. Each question is asked to the
// (mocked) Answer API with its visible text, and the answer must be selected in the dialog.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch { /* optional dev dependency */ }
const skip = JSDOM ? false : 'jsdom is not installed (npm install)';

const BLOCK = /^(DIV|P|LABEL|LEGEND|FIELDSET|LI|UL|H1|H2|H3|H4|FORM|FOOTER|HEADER|SECTION|BUTTON)$/;

function setupWindow() {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const hidden = element => Boolean(element.closest?.('.sr, [hidden]'));
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    const size = hidden(this) || !this.isConnected ? 0 : 10;
    return { width: size, height: size, top: 0, left: 0, right: size, bottom: size };
  };
  // jsdom has no layout, so innerText is approximated: block elements start a new line.
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    get() {
      const walk = node => node.nodeType === 3 ? node.textContent
        : node.nodeType === 1 && !hidden(node)
          ? (BLOCK.test(node.tagName) ? '\n' : '') + [...node.childNodes].map(walk).join('') + (BLOCK.test(node.tagName) ? '\n' : '')
          : '';
      return walk(this).replace(/\n\s*\n+/g, '\n').trim();
    }
  });
  window.HTMLElement.prototype.scrollIntoView = () => {};
  return window;
}

// Question markup variants seen across LinkedIn versions.
const variants = {
  // Classic fieldset with a legend.
  legend: (q, id) => `<fieldset class="a1"><legend><span>${q.text}</span>${q.required ? ' <span>*</span>' : ''}</legend>
    ${q.options.map((o, i) => `<div><input class="sr" type="radio" id="${id}-${i}" name="${id}" value="${o}"><label for="${id}-${i}">${o}</label></div>`).join('')}
    <div class="err"></div></fieldset>`,
  // Fieldset without a legend; the question text sits above it.
  bareFieldset: (q, id) => `<div class="k9x"><span class="t2q">${q.text}${q.required ? ' *' : ''}</span>
    <fieldset class="z7">${q.options.map((o, i) => `<div><input class="sr" type="radio" id="${id}-${i}" name="${id}" value="urn:li:${id}:${i}"><label for="${id}-${i}">${o}</label></div>`).join('')}</fieldset>
    <div class="err"></div></div>`,
  // Generated class names only, labels wrapping the inputs, required marker in its own span.
  generated: (q, id) => `<div class="_x1"><div class="_x2"><p class="_x3">${q.text}</p>${q.required ? '<span class="_x4">*</span>' : ''}</div>
    <div class="_x5">${q.options.map(o => `<label class="_x6"><input class="sr" type="radio" name="${id}" value="${o}"><span>${o}</span></label>`).join('')}</div>
    <div class="err"></div></div>`,
  // radiogroup with aria-labelledby.
  ariaGroup: (q, id) => `<div><div id="${id}-title">${q.text}${q.required ? '*' : ''}</div>
    <div role="radiogroup" aria-labelledby="${id}-title">${q.options.map((o, i) => `<input class="sr" type="radio" id="${id}-${i}" name="${id}" value="${o}"><label for="${id}-${i}">${o}</label>`).join('')}</div>
    <div class="err"></div></div>`,
  // No <label> and no value (every radio is "on"); the option text sits next to the radio.
  siblingText: (q, id) => `<div class="_q1"><span class="_q2">${q.text}${q.required ? '*' : ''}</span>
    <div class="_q3">${q.options.map(o => `<div class="_opt"><span class="_q4"><input class="sr" type="radio" name="${id}"></span><span class="_q5">${o}</span></div>`).join('')}</div>
    <div class="err"></div></div>`,
  // Every radio is labelled by the question title; the option text sits next to it.
  sharedTitle: (q, id) => `<div class="_r1"><span class="_r2" id="${id}-title">${q.text}${q.required ? '*' : ''}</span>
    <div class="_r3">${q.options.map(o => `<div class="_opt"><input class="sr" type="radio" name="${id}" aria-labelledby="${id}-title"><span>${o}</span></div>`).join('')}</div>
    <div class="err"></div></div>`,
  // Every radio carries the question as its aria-label.
  sharedAriaLabel: (q, id) => `<div class="_r1"><span class="_r2">${q.text}${q.required ? '*' : ''}</span>
    <div class="_r3">${q.options.map(o => `<div class="_opt"><input class="sr" type="radio" name="${id}" aria-label="${q.text}"><span>${o}</span></div>`).join('')}</div>
    <div class="err"></div></div>`,
  text: (q, id) => `<div class="_t1"><label for="${id}">${q.text}${q.required ? ' *' : ''}</label><input type="text" id="${id}">
    <div class="err"></div></div>`,
  select: (q, id) => `<div class="_s1"><label for="${id}">${q.text}${q.required ? ' *' : ''}</label><select id="${id}"><option value="">Select an option</option>${q.options.map(o => `<option>${o}</option>`).join('')}</select>
    <div class="err"></div></div>`
};

// A dialog that behaves like LinkedIn: Next validates required questions on the page and shows
// "This field is required" (without any known error class) instead of advancing.
function linkedInDialog(window, pages) {
  const { document } = window;
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-label', 'Apply to Zenshastra');
  document.body.append(dialog);
  let page = 0;
  let submitted = false;
  const value = (q, id) => {
    if (q.kind === 'text' || q.kind === 'select') return document.getElementById(id).value;
    const checked = dialog.querySelector(`input[name="${id}"]:checked`);
    if (!checked) return '';
    return checked.closest('label, ._opt')?.textContent.trim() || document.querySelector(`label[for="${checked.id}"]`).textContent.trim();
  };
  const render = () => {
    if (submitted) {
      dialog.innerHTML = '<h2>Application submitted</h2><p>Your application was sent to Zenshastra.</p>';
      return;
    }
    const last = page === pages.length - 1;
    dialog.innerHTML = `<header><h2>Apply to Zenshastra</h2></header>
      <div><span>${page + 1}/${pages.length} pages</span><h3>Additional Questions</h3>
      <form>${pages[page].map((q, i) => `<div data-q="${i}">${variants[q.kind](q, `p${page}q${i}`)}</div>`).join('')}</form></div>
      <footer><button type="button" class="artdeco-button--secondary">Back</button>
      <button type="button" class="artdeco-button--primary">${last ? 'Submit application' : 'Next'}</button></footer>`;
    // Like LinkedIn, a field's error goes away once its value changes.
    dialog.querySelector('form').addEventListener('input', event => {
      const error = event.target.closest('[data-q]')?.querySelector('.err');
      if (error) error.textContent = '';
    });
    pages[page].forEach((q, i) => {
      if (q.preselect) dialog.querySelector(`[data-q="${i}"] input[value="${q.preselect}"]`).checked = true;
    });
    dialog.querySelector('.artdeco-button--primary').addEventListener('click', () => {
      let valid = true;
      pages[page].forEach((q, i) => {
        const error = dialog.querySelector(`[data-q="${i}"] .err`);
        const given = value(q, `p${page}q${i}`);
        const message = q.required && !given ? 'This field is required' : given ? q.validate?.(given) || '' : '';
        error.textContent = message;
        if (message) valid = false;
        else q.filled = value(q, `p${page}q${i}`);
      });
      if (!valid) return;
      if (last) submitted = true; else page++;
      render();
    });
  };
  render();
  return dialog;
}

async function runApplication(pages, apiAnswer, onAsk, opts = {}) {
  const window = setupWindow();
  const asked = [];
  const screenshots = [];
  const statuses = [];
  window.chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: async message => {
        if (message.type === 'APPLICATION_STATE') statuses.push(message.state.status);
        if (message.type !== 'ANSWER_APPLICATION_QUESTIONS') return {};
        asked.push(...message.questions);
        screenshots.push(Boolean(message.withScreenshot));
        const list = message.questions.map(question => ({ question, answer: apiAnswer(question.replace(/ \[[^\]]*\]$/, '').replace(/ \([^()]*\)$/, ''), message) ?? null }));
        await onAsk?.({ window, dialog });
        return { ok: true, answers: {}, list };
      }
    }
  };
  window.console = process.env.E2E_DEBUG ? console : { log() {}, warn() {}, error() {}, table() {} };
  const dialog = linkedInDialog(window, pages);
  window.eval(fs.readFileSync(process.env.CONTENT_JS || 'content.js', 'utf8'));
  const result = await window.eval(`runEasyApply({ type: 'APPLY_JOB', job: { job_id: '1' }, profile: {}, answers: {}, allowSubmit: ${JSON.stringify(opts.allowSubmit)} })`)
    .catch(error => ({ ok: false, error: error.message }));
  return { result, asked, screenshots, statuses, document: window.document };
}

const answersByQuestion = {
  'Are you comfortable working in an onsite setting?': 'Yes',
  'are you with the salary 4.2LPA fixed?': 'Yes',
  'Will you be able to relocate to Gurugram?': 'No',
  'Do you have a valid work permit?': 'Yes',
  'How many years of experience do you have with Java?': '3',
  'What is your notice period?': '15 days'
};
const question = (kind, text, extra = {}) => ({ kind, text, required: true, options: ['Yes', 'No'], ...extra });

for (const kind of ['legend', 'bareFieldset', 'generated', 'ariaGroup']) {
  test(`asks the API with the real question text and selects its answer (${kind} markup)`, { skip }, async () => {
    const pages = [
      [question(kind, 'Are you comfortable working in an onsite setting?', { preselect: kind === 'bareFieldset' ? 'urn:li:p0q0:1' : 'No' }),
        question(kind, 'are you with the salary 4.2LPA fixed?')],
      [question(kind, 'Will you be able to relocate to Gurugram?'), question('text', 'How many years of experience do you have with Java?')],
      [question('select', 'What is your notice period?', { options: ['Immediate', '15 days', '30 days'] })]
    ];
    const { result, asked, screenshots } = await runApplication(pages, text => answersByQuestion[text]);
    assert.equal(result.ok, true, result.error);
    // Every question was filled, so no screenshot was taken.
    assert.ok(screenshots.every(sent => !sent));
    assert.deepEqual(asked.sort(), [
      'How many years of experience do you have with Java? [Answer format: a plain number only, no currency symbols, units, ranges or words]',
      'What is your notice period? (Immediate/15 days/30 days)',
      'Will you be able to relocate to Gurugram? (Yes/No)',
      'are you with the salary 4.2LPA fixed? (Yes/No)'
    ]);
    // LinkedIn's saved answer is kept; everything else comes from the API.
    assert.deepEqual(pages.flat().map(q => q.filled), ['No', 'Yes', 'No', '3', '15 days']);
  });
}

test('radios with no label or value are sent with their visible option text and the right one is selected', { skip }, async () => {
  const pages = [[question('siblingText', 'Are you willing to take a drug test, in accordance with local law/regulations?'),
    question('siblingText', 'Will you be able to relocate to Gurugram?')]];
  const { result, asked } = await runApplication(pages, text => text === 'Will you be able to relocate to Gurugram?' ? 'Yes' : 'No');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(asked, [
    'Are you willing to take a drug test, in accordance with local law/regulations? (Yes/No)',
    'Will you be able to relocate to Gurugram? (Yes/No)'
  ]);
  // Both radios share the value "on", so "No" must be picked by position, not by value.
  assert.deepEqual(pages.flat().map(q => q.filled), ['No', 'Yes']);
});

for (const kind of ['sharedTitle', 'sharedAriaLabel']) {
  test(`radios labelled with the question text are sent with Yes/No options and answered (${kind} markup)`, { skip }, async () => {
    const pages = [[question(kind, "Are you authorized to work in the job's location?"),
      question(kind, 'Do you reside within the United States?')]];
    const { result, asked } = await runApplication(pages, text => text.startsWith('Are you authorized') ? 'Yes' : 'No');
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(asked, [
      "Are you authorized to work in the job's location? (Yes/No)",
      'Do you reside within the United States? (Yes/No)'
    ]);
    assert.deepEqual(pages.flat().map(q => q.filled), ['Yes', 'No']);
  });
}

test('a null API answer is left empty instead of guessed, and the job is not submitted', { skip }, async () => {
  const pages = [[question('generated', 'are you with the salary 4.2LPA fixed?'), question('generated', 'Do you have a valid work permit?')]];
  const { result, screenshots } = await runApplication(pages, text => text === 'Do you have a valid work permit?' ? 'Yes' : null);
  assert.equal(result.ok, false);
  assert.match(result.error, /"are you with the salary 4\.2LPA fixed\?" → API returned a null answer/);
  // The job failed only after one retry with a screenshot.
  assert.deepEqual(screenshots, [false, true]);
  // The page was never sent to LinkedIn, so no guessed "No"/"0" went out.
  assert.deepEqual(pages.flat().map(q => q.filled ?? null), [null, null]);
});

test('a question the bot could not fill is asked again with a screenshot and its answer is filled', { skip }, async () => {
  const pages = [[question('generated', 'are you with the salary 4.2LPA fixed?'), question('text', 'What is your notice period?')]];
  const { result, asked, screenshots } = await runApplication(pages, (text, message) =>
    text === 'What is your notice period?' ? '15 days' : message.withScreenshot ? 'Yes' : null);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(screenshots, [false, true]);
  // Only the unanswered question went out with the screenshot.
  assert.deepEqual(asked.slice(2), ['are you with the salary 4.2LPA fixed? (Yes/No)']);
  assert.deepEqual(pages.flat().map(q => q.filled), ['Yes', '15 days']);
});

test('an answer LinkedIn marks invalid is asked again with a screenshot and the new answer is filled', { skip }, async () => {
  const pages = [[question('text', 'What is your email address?', { validate: given => given.includes('@') ? '' : 'Please enter a valid email address' })]];
  const { result, asked, screenshots } = await runApplication(pages, (text, message) => message.withScreenshot ? 'a@b.co' : 'not an email');
  assert.equal(result.ok, true, result.error);
  // The invalid input went straight to the screenshot request, with LinkedIn's error in the question.
  assert.deepEqual(screenshots, [false, true]);
  assert.match(asked[1], /LinkedIn rejected the answer "not an email" with the error "Please enter a valid email address"/);
  assert.deepEqual(pages.flat().map(q => q.filled), ['a@b.co']);
});

test('an answer matching no option fails with the question text, not an option label', { skip }, async () => {
  const pages = [[question('bareFieldset', 'are you with the salary 4.2LPA fixed?')]];
  const { result } = await runApplication(pages, () => 'Maybe later');
  assert.equal(result.ok, false);
  assert.match(result.error, /"are you with the salary 4\.2LPA fixed\?"/);
  assert.match(result.error, /did not match any option/);
});

// The user types into the form while the bot waits for the Answer API. jsdom cannot create
// trusted events, so the content script's listener gets one shaped like the browser's.
function userTypes(window, field, value) {
  field.value = value;
  window.onUserInput({ isTrusted: true, type: 'input', target: field, composedPath: () => [field] });
}

test('editing the form pauses the bot, keeps the edit and continues on Resume', { skip }, async () => {
  const pages = [[question('text', 'What is your notice period?')], [question('generated', 'Do you have a valid work permit?')]];
  let typed = false;
  const { result, statuses } = await runApplication(pages, text => (text === 'What is your notice period?' ? '90 days' : 'Yes'), async ({ window, dialog }) => {
    if (typed) return;
    typed = true;
    userTypes(window, dialog.querySelector('input[type="text"]'), '15 days');
    setTimeout(() => window.setControl('bot'), 400);
  });
  assert.equal(result.ok, true, result.error);
  // Paused exactly once, by the user's edit; the bot's own clicks never pause it.
  assert.equal(statuses.filter(status => status === 'paused').length, 1);
  // The bot answered the next page itself but never replaced what the user typed.
  assert.deepEqual(pages.flat().map(q => q.filled), ['15 days', 'Yes']);
});

test('a user who finishes and submits the application themselves gets it recorded as submitted', { skip }, async () => {
  const pages = [[question('text', 'What is your notice period?')]];
  const { result } = await runApplication(pages, () => '90 days', async ({ window, dialog }) => {
    userTypes(window, dialog.querySelector('input[type="text"]'), '15 days');
    window.setControl('manual');
    setTimeout(() => dialog.querySelector('.artdeco-button--primary').click(), 200);
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.status, 'submitted');
  assert.equal(pages[0][0].filled, '15 days');
});

test('closing the application while paused ends it with a clear error', { skip }, async () => {
  const pages = [[question('text', 'What is your notice period?')]];
  const { result } = await runApplication(pages, () => '90 days', async ({ window, dialog }) => {
    userTypes(window, dialog.querySelector('input[type="text"]'), '15 days');
    setTimeout(() => dialog.remove(), 100);
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /closed before it was submitted/);
});

test('with auto-submit off, the bot fills the form then stops at review without submitting', { skip }, async () => {
  const pages = [[question('legend', 'Are you comfortable working in an onsite setting?', { preselect: 'No' })]];
  const { result, document } = await runApplication(pages, (q) => answersByQuestion[q], null, { allowSubmit: false });
  assert.equal(result.status, 'manual');
  assert.equal(result.needsUser, true);
  assert.match(result.reason, /review|submit it yourself/i);
  // The dialog was never submitted — it is left on the form for the user.
  assert.doesNotMatch(document.body.textContent, /Application submitted/);
});
