const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
function harness() {
  let clock = 0;
  const states = [];
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {}, table() {} },
    location: { href: 'https://www.linkedin.com/jobs/view/1/' },
    document: { getElementById: () => null },
    Date: class extends Date { static now() { return clock; } },
    setTimeout: (fn, ms) => { clock += ms; fn(); },
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    chrome: { runtime: { sendMessage: async message => { if (message.state) states.push(message.state); return {}; }, onMessage: { addListener() {} } } },
    states
  });
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  return { context, states, run: code => vm.runInContext(code, context) };
}

test('recognizes Next via accessibility label even if visible text is an icon', () => {
  const { context, run } = harness();
  context.button = {
    innerText: '→', getAttribute: name => name === 'aria-label' ? 'Continue to next step' : null,
    getBoundingClientRect: () => ({ width: 60, height: 30 })
  };
  context.root = { querySelectorAll: () => [context.button] };
  assert.equal(run('findButton(root, /next|continue/i)'), context.button);
});

test('waits until Next is enabled after asynchronous validation', async () => {
  const { run } = harness();
  run(`
    const nextButton = { id: 'next' };
    let nextChecks = 0;
    findApplyModal = () => ({});
    findApplicationActions = () => ({ submit: null, next: ++nextChecks >= 3 ? nextButton : null });
  `);
  assert.equal((await run('waitForApplicationAction()')).next.id, 'next');
  assert.equal(run('nextChecks'), 3);
});

test('question-first flow fills answers, clicks Next, then submits the review step', async () => {
  const { run, states } = harness();
  run(`
    let page = 0;
    let clicks = [];
    const modal = {};
    openEasyApplyForm = async () => modal;
    findApplyModal = () => modal;
    fillApplicationStep = async () => page === 0 && !activeApplication.answers.experience
      ? [{ key: 'experience', label: 'Experience', type: 'text', required: true }] : [];
    resolveMissingWithAnswerApi = async () => {
      activeApplication.answers.experience = '3';
      return { experience: '3' };
    };
    submittedMessageVisible = () => clicks.includes('submit');
    waitForApplicationAction = async () => ({ modal, next: page < 2 ? { id: 'next' } : null, submit: page === 2 ? { id: 'submit' } : null });
    applicationStepSignature = () => String(page);
    clickElement = button => { clicks.push(button.id); if (button.id === 'next') page++; };
    waitForApplicationStep = async () => ({ modal, questions: [] });
    collectValidationQuestions = () => [];
  `);
  const result = await run("runEasyApply({ job: { job_id: '1' }, answers: {} })");
  assert.equal(result.status, 'submitted');
  assert.equal(run("clicks.join(',')"), 'next,next,submit');
  assert.equal(states.at(-1).status, 'submitted');
});

test('a question the answer API cannot resolve fails without going to the dashboard', async () => {
  const { run, states } = harness();
  run(`
    const question = { key: 'years', label: 'Years', type: 'text', required: true };
    openEasyApplyForm = async () => ({});
    findApplyModal = () => ({});
    fillApplicationStep = async () => [question];
    resolveMissingWithAnswerApi = async () => ({});
  `);
  await assert.rejects(run("runEasyApply({ job: { job_id: '1' }, answers: { years: 'bad answer' } })"), /Years/);
  assert.ok(!states.some(state => state.status === 'needs_answers'));
});

test('API answers are matched by position when the echoed question text differs', async () => {
  const { run, context } = harness();
  const sent = [];
  context.sent = sent;
  run(`sendAnswerRequest = async message => {
    sent.push(message);
    return { ok: true, answers: {}, list: [{ question: 'something else', answer: 'Yes', found_in_resume: false }] };
  };`);
  run("activeApplication = { answers: {}, apiAskedKeys: new Set(), profile: {} }");
  const answers = await run("resolveMissingWithAnswerApi([{ key: 'adult', label: 'Are you 18 years or older?', type: 'radio', options: [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }] }])");
  assert.equal(JSON.stringify(sent[0].questions), JSON.stringify(['Are you 18 years or older? (Yes/No)']));
  assert.equal(answers.adult, 'Yes');
});

test('corrected answer can replace a preselected radio option', () => {
  const { run, context } = harness();
  context.group = { type: 'radio', options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }], inputs: [{ checked: true }, { checked: false }] };
  run('clickChoiceInput = input => { group.inputs.forEach(item => { item.checked = item === input; }); };');
  assert.equal(run("applyChoiceGroup(group, false)"), true);
  assert.equal(context.group.inputs[1].checked, true);
  assert.equal(context.group.inputs[0].checked, false);
});

test('option matching does not confuse 1 with 10 or accept an empty placeholder', () => {
  const { run } = harness();
  assert.equal(run("chooseOption([{ value: '', label: 'Select' }, { value: '10', label: '10' }], '1')"), undefined);
});

function actionButton(name, attributes = [], primary = false) {
  return {
    innerText: name, attributes, querySelector: () => null,
    getAttribute: key => attributes.find(attribute => attribute.name === key)?.value || null,
    getBoundingClientRect: () => ({ width: 100, height: 30 }),
    closest: () => primary ? {} : null, matches: selector => primary && selector.includes("artdeco-button--primary")
  };
}

test('Review on screenshot page 4/5 is an advance action, never submit', () => {
  const { context, run } = harness();
  const review = actionButton('Review', [], true);
  context.modal = { innerText: 'Additional Questions 4/5 pages', querySelectorAll: () => [actionButton('Back'), review] };
  const action = run('findApplicationActions(modal)');
  assert.equal(action.next, review);
  assert.equal(action.submit, null);
});

test('action attributes identify navigation independently of its visible label', () => {
  const { context, run } = harness();
  const button = actionButton('Proceed', [{ name: 'data-easy-apply-next-button', value: '' }]);
  context.modal = { querySelectorAll: () => [button] };
  assert.equal(run('findApplicationActions(modal)').next, button);
});

test('unknown footer primary works on intermediate and final pages, excluding destructive controls', () => {
  const { context, run } = harness();
  const button = actionButton('Proceed', [], true);
  context.modal = { innerText: '4/5 pages', querySelectorAll: () => [button] };
  assert.equal(run('findApplicationActions(modal)').next, button);
  context.modal.innerText = '5/5 pages';
  assert.equal(run('findApplicationActions(modal)').next, button);
  context.modal.innerText = '4/5 pages';
  button.innerText = 'Discard';
  assert.equal(run('findApplicationActions(modal)').next, null);
});

test('asterisk-only required labels remain required after question label cleanup', () => {
  const { context, run } = harness();
  const label = { htmlFor: 'wordpress-years', innerText: 'How many years with WordPress?*' };
  context.root = { querySelectorAll: () => [label] };
  context.field = { id: label.htmlFor, getAttribute: () => null, closest: () => null };
  const question = run("questionForField(field, 'text', root)");
  assert.equal(question.label, 'How many years with WordPress?');
  assert.equal(question.required, true);
});

test('technology-specific experience is not guessed from total career years', () => {
  const { run } = harness();
  assert.equal(run("profileAnswer('How many years of work experience do you have with WordPress?', { experienceYears: 3.5 })"), '');
  assert.equal(run("profileAnswer('How many years of work experience do you have with Shopify?', { experienceYears: 3.5 })"), '');
  assert.equal(run("profileAnswer('Total years of experience', { experienceYears: 3.5 })"), '3.5');
});

test('primary footer action works with arbitrary labels, icons and no page counter', () => {
  const { context, run } = harness();
  for (const label of ['Proceed', 'Finish', 'Save and continue', 'आगे बढ़ें', '→', '']) {
    const primary = actionButton(label, [], true);
    context.modal = { innerText: 'Application', querySelectorAll: () => [actionButton('Review resume'), primary] };
    assert.equal(run('findApplicationActions(modal)').next, primary);
  }
});

test('form-associated submit control needs neither a known label nor footer classes', () => {
  const { context, run } = harness();
  const button = { ...actionButton('Go'), type: 'submit', form: {} };
  context.modal = { querySelectorAll: () => [button] };
  assert.equal(run('findApplicationActions(modal)').next, button);
});

test('ambiguous primary actions and disabled controls are not clicked', () => {
  const { context, run } = harness();
  const first = actionButton('Proceed', [], true);
  const second = actionButton('Another action', [], true);
  context.modal = { querySelectorAll: () => [first, second] };
  assert.equal(run('findApplicationActions(modal)').next, null);
  first.disabled = true;
  context.modal.querySelectorAll = () => [first];
  assert.equal(run('findApplicationActions(modal)').next, null);
});

test('unknown final action is recognized as submission only after confirmation appears', async () => {
  const { context, run, states } = harness();
  const button = actionButton('Finish', [], true);
  context.modal = { innerText: 'Application', querySelectorAll: () => [button] };
  run(`
    let clicked = false;
    openEasyApplyForm = async () => modal;
    findApplyModal = () => clicked ? null : modal;
    fillApplicationStep = async () => [];
    submittedMessageVisible = () => clicked;
    applicationStepSignature = () => 'review';
    clickElement = () => { clicked = true; };
  `);
  assert.equal((await run("runEasyApply({ job: { job_id: '1' } })")).status, 'submitted');
  assert.equal(states.at(-1).status, 'submitted');
});

test('closing a modal without success confirmation does not count as submitted', async () => {
  const { run } = harness();
  run('findApplyModal = () => null; submittedMessageVisible = () => false;');
  await assert.rejects(run("waitForApplicationStep('review', 500)"), /form did not advance/);
});

test('API answers like "Yes, I am comfortable" or true select the Yes option', () => {
  const { run } = harness();
  run("options = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }]");
  assert.equal(run("chooseOption(options, 'Yes, I am comfortable relocating').label"), 'Yes');
  assert.equal(run("chooseOption(options, 'true').label"), 'Yes');
  assert.equal(run("chooseOption(options, 'Maybe')"), undefined);
});

test('numeric experience fields get only the number from answers like "3.5 years"', () => {
  const { run, context } = harness();
  context.field = { type: 'text', id: 'x-numeric', getAttribute: name => name === 'aria-describedby' ? 'err' : null };
  context.document.getElementById = () => null;
  assert.equal(run("numericValue(field, '3.5 years')"), '3.5');
  context.document.getElementById = () => ({ textContent: 'Enter a whole number between 0 and 99' });
  assert.equal(run("numericValue(field, '3.5 years')"), '3');
  assert.equal(run("numericField({ type: 'text', id: '', getAttribute: () => null }, { label: 'How many years of professional experience do you have as a Software developer?' })"), true);
});

test('the field format read from the markup is sent with the question', () => {
  const { run, context } = harness();
  context.field = { type: 'text', id: 'x-numeric', maxLength: 20, getAttribute: () => null };
  assert.equal(run("numericValue(field, '6,00,000')"), '600000');
  assert.equal(
    run("questionTextForApi({ label: 'What is your Expected CTC?', format: fieldFormat(field, { label: 'What is your Expected CTC?' }) })"),
    'What is your Expected CTC? [Answer format: a plain number only, no currency symbols, units, ranges or words; at most 20 characters]'
  );
});

test('an answer LinkedIn rejects is sent back with its error for a corrected answer', async () => {
  const { run, context } = harness();
  const sent = [];
  context.sent = sent;
  run(`sendAnswerRequest = async message => {
    sent.push(message.questions[0]);
    return { ok: true, answers: {}, list: [{ answer: sent.length === 1 ? '₹6 – ₹10 LPA' : '600000' }] };
  };
  activeApplication = { answers: {}, apiAskedKeys: new Set(), profile: {} };
  question = { key: 'expected_ctc', label: 'What is your Expected CTC?', type: 'text' };`);
  await run('resolveMissingWithAnswerApi([question])');
  assert.equal(run('activeApplication.answers.expected_ctc'), '₹6 – ₹10 LPA');
  // Asked already and not rejected: no second call.
  assert.deepEqual({ ...(await run('resolveMissingWithAnswerApi([question])')) }, {});
  const rejected = "({ ...question, rejected: rejection('₹6 – ₹10 LPA', 'Invalid input') })";
  await run(`resolveMissingWithAnswerApi([${rejected}])`);
  assert.equal(sent[1], 'What is your Expected CTC? [LinkedIn rejected the answer "₹6 – ₹10 LPA" with the error "Invalid input"; give a corrected answer in the format the field accepts]');
  assert.equal(run('activeApplication.answers.expected_ctc'), '600000');
  // Retries stop after MAX_ANSWER_ATTEMPTS calls in total.
  await run(`resolveMissingWithAnswerApi([${rejected}])`);
  await run(`resolveMissingWithAnswerApi([${rejected}])`);
  assert.equal(sent.length, 3);
});

test('a null answer from the backend is not replaced with a default', async () => {
  const { run } = harness();
  run(`sendAnswerRequest = async () => ({ ok: true, answers: {}, list: [{ question: 'Notice period (in days)', answer: null, found_in_resume: false }] });
    activeApplication = { answers: {}, apiAskedKeys: new Set(), profile: {} };`);
  const answers = await run("resolveMissingWithAnswerApi([{ key: 'notice_period_in_days', label: 'Notice period (in days)', type: 'text' }])");
  assert.equal(answers.notice_period_in_days, undefined);
  assert.equal(run('activeApplication.answers.notice_period_in_days'), undefined);
  assert.match(run('activeApplication.reasons.notice_period_in_days'), /null answer/);
});

test('null-only API answers leave the question unresolved instead of guessing', async () => {
  const { run, states } = harness();
  run(`
    let fills = 0;
    const modal = {};
    openEasyApplyForm = async () => modal;
    findApplyModal = () => modal;
    const question = { key: 'python_years', label: 'Years with Python', type: 'text', required: true };
    fillApplicationStep = async () => { fills++; return [question]; };
    resolveMissingWithAnswerApi = async () => {
      activeApplication.reasons = { python_years: 'API returned a null answer' };
      return {};
    };
    submittedMessageVisible = () => false;
  `);
  const result = await run("runEasyApply({ job: { job_id: '1' }, answers: {} })").catch(error => ({ error: error.message }));
  const message = result.error || states.at(-1).error || '';
  assert.match(message, /Years with Python/);
  assert.equal(run('fills'), 1);
  assert.notEqual(states.at(-1).status, 'submitted');
});
