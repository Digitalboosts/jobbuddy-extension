const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function harness({ stubStartApplication = true } = {}) {
  const state = {};
  const started = [];
  const event = () => ({ addListener() {}, removeListener() {} });
  const context = vm.createContext({
    console, setTimeout, clearTimeout, URL, importScripts() {},
    chrome: {
      runtime: { onInstalled: event(), onMessage: event(), onMessageExternal: event() },
      action: { onClicked: event() }, alarms: { onAlarm: event(), async create() {} },
      tabs: { async sendMessage() {} },
      storage: { local: {
        async get() { return structuredClone(state); },
        async set(value) { Object.assign(state, structuredClone(value)); }
      } }
    },
    started
  });
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), context);
  if (stubStartApplication) vm.runInContext('startApplication = async job => { started.push(job.job_id); };', context);
  state.jobs = [{ job_id: '1' }, { job_id: '2' }];
  state.applicationQueue = { active: true, pending: structuredClone(state.jobs), currentJobId: null, submitted: 0, failed: 0 };
  return { state, started, run: code => vm.runInContext(code, context) };
}

test('collection never auto applies, including legacy enabled configs', async () => {
  const { state, started, run } = harness();
  await run(`
    buildSearchUrl = () => 'https://www.linkedin.com/jobs/search/';
    chrome.tabs.create = async () => ({ id: 42 });
    waitForContentReady = async () => {};
    sendCollectWithRetry = async () => ({ ok: true });
    runAutomatedCollection({ searches: [{ term: 'Developer' }], application: { enabled: true } });
  `);
  assert.deepEqual(started, []);
  assert.equal(state.runState.status, 'completed');
});

test('manual apply requires matching and enforces two attempts including failures', async () => {
  const { state, started, run } = harness();
  state.jobs = ['1', '2', '3'].map(job_id => ({ job_id, match: { score: 85 } }));
  state.manualApplySession = { limit: 2, attempted: [] };
  state.jobs[0].match = null;
  await assert.rejects(run("startManualApplication({ job: { job_id: '1' } })"), /Match with Resume/);
  state.jobs[0].match = { score: 85 };
  await run("startManualApplication({ job: { job_id: '1' } })");
  await assert.rejects(run("startManualApplication({ job: { job_id: '2' } })"), /Current operation/);
  await run("setApplicationState({ job: { job_id: '1' }, status: 'submitted' })");
  assert.deepEqual(started, ['1']);
  await assert.rejects(run("startManualApplication({ job: { job_id: '1' } })"), /already attempt/);
  await run("startManualApplication({ job: { job_id: '2' } })");
  await run("setApplicationState({ job: { job_id: '2' }, status: 'error' })");
  await assert.rejects(run("startManualApplication({ job: { job_id: '3' } })"), /limit reached/);
  assert.deepEqual(started, ['1', '2']);
  assert.equal(state.runState.submitted, 1);
  assert.equal(state.runState.failed, 1);
});

test('a failed application can be retried without using another attempt', async () => {
  const { state, started, run } = harness();
  state.jobs = ['1', '2'].map(job_id => ({ job_id, match: { score: 85 } }));
  state.manualApplySession = { limit: 1, attempted: [] };
  await run("startManualApplication({ job: { job_id: '1' } })");
  await run("setApplicationState({ job: { job_id: '1' }, status: 'error', error: 'Form did not open' })");
  await run("startManualApplication({ job: { job_id: '1' } })");
  assert.deepEqual(started, ['1', '1']);
  assert.deepEqual(state.manualApplySession.attempted, ['1']);
  assert.equal(state.jobs[0].application_status, 'opening');
  assert.equal(state.jobs[0].application_error, '');
  await run("setApplicationState({ job: { job_id: '1' }, status: 'submitted' })");
  await assert.rejects(run("startManualApplication({ job: { job_id: '1' } })"), /already attempt/);
  await assert.rejects(run("startManualApplication({ job: { job_id: '2' } })"), /limit reached/);
});

test('concurrent Apply clicks cannot start two applications', async () => {
  const { started, run } = harness();
  const results = await Promise.allSettled([
    run("startManualApplication({ job: { job_id: '1' } })"),
    run("startManualApplication({ job: { job_id: '2' } })")
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(started.length, 1);
});

test('does not dispatch apply to a different job page', async () => {
  const { run } = harness();
  run("chrome.tabs.sendMessage = async () => ({ jobId: 'wrong-job', readyState: 'complete' });");
  await assert.rejects(run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 1)"), /page did not become ready/);
});

test('a job page LinkedIn redirects to its home page fails at once with the reason', async () => {
  const { run } = harness();
  run(`
    let commands = 0;
    chrome.tabs.get = async () => ({ status: 'complete', url: 'https://www.linkedin.com/feed/' });
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '', readyState: 'complete' };
      commands++;
    };
  `);
  await assert.rejects(run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } })"), /opened \/feed\/ instead of this job/);
  assert.equal(run('commands'), 0);
});

test("surfaces the adapter's own failure reason, not a hardcoded LinkedIn message", async () => {
  // content-indeed reports `reason` (content.js reports `error`); either must reach the user,
  // so an Indeed failure never reads "LinkedIn application failed."
  const { run } = harness();
  run(`
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '1', readyState: 'complete' };
      return { ok: false, status: 'manual', needsUser: true, reason: 'This Indeed job applies on the company site.' };
    };
  `);
  await assert.rejects(
    run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 1)"),
    (err) => /This Indeed job applies on the company site\./.test(err.message) && !/LinkedIn/.test(err.message)
  );
});

test('a bare ok:false failure falls back to a platform-neutral message', async () => {
  const { run } = harness();
  run(`
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '1', readyState: 'complete' };
      return { ok: false };
    };
  `);
  await assert.rejects(
    run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 1)"),
    (err) => /could not be completed/i.test(err.message) && !/LinkedIn/.test(err.message)
  );
});

test('a job page still loading or on the job is not taken for a redirect', async () => {
  const { run } = harness();
  run(`
    let probes = 0;
    chrome.tabs.get = async () => probes < 4
      ? { status: 'loading', url: 'https://www.linkedin.com/feed/' }
      : { status: 'complete', url: 'https://www.linkedin.com/jobs/search/?currentJobId=1' };
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return ++probes < 6 ? { jobId: '', readyState: 'loading' } : { jobId: '1', readyState: 'complete' };
      return { ok: true };
    };
  `);
  assert.equal((await run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 10)")).ok, true);
});

test('does not replay an application when its response channel disconnects', async () => {
  const { run } = harness();
  run(`
    let commands = 0;
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '1', readyState: 'complete' };
      commands++;
      throw new Error('Message port closed');
    };
  `);
  await assert.rejects(run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 1)"), /Message port closed/);
  assert.equal(run('commands'), 1);
});

test('rejects invalid apply limits instead of silently attempting every job', () => {
  const { run } = harness();
  for (const value of [0, -1, 1.5, 101, 'invalid', null]) {
    assert.throws(() => run(`applicationLimit(${JSON.stringify(value)})`), /whole number/);
  }
  assert.equal(run('applicationLimit()'), 5);
});

test('resumes the application when LinkedIn reloads the page on Easy Apply', async () => {
  const { state, run } = harness();
  state.applicationState = { status: 'filling', job: { job_id: '1' } };
  state.applicationAnswers = { notice: '30 days' };
  run(`
    var sent = [];
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '1', readyState: 'complete' };
      sent.push(message);
      if (sent.length === 1) {
        notifyContentReady(42);
        throw new Error('The message channel closed before a response was received.');
      }
      return { ok: true, status: 'submitted' };
    };
  `);
  assert.equal((await run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' }, answers: {} }, 1)")).status, 'submitted');
  assert.equal(run("sent.map(message => message.type).join(',')"), 'APPLY_JOB,RESUME_APPLY');
  assert.equal(run('sent[1].answers.notice'), '30 days');
});

test('never resends an application once Submit was clicked, even if the page reloads', async () => {
  const { state, run } = harness();
  state.applicationState = { status: 'submitting', job: { job_id: '1' } };
  run(`
    var commands = 0;
    chrome.tabs.get = async () => ({ status: 'loading', url: 'https://www.linkedin.com/jobs/view/1/' });
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '1', readyState: 'complete' };
      commands++;
      notifyContentReady(42);
      throw new Error('Message port closed');
    };
  `);
  await assert.rejects(run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 1)"), /Message port closed/);
  assert.equal(run('commands'), 1);
});

test('stops resuming after repeated page reloads', async () => {
  const { state, run } = harness();
  state.applicationState = { status: 'filling', job: { job_id: '1' } };
  run(`
    var commands = 0;
    chrome.tabs.sendMessage = async (id, message) => {
      if (message.type === 'APPLICATION_PAGE_READY') return { jobId: '1', readyState: 'complete' };
      commands++;
      notifyContentReady(42);
      throw new Error('Message port closed');
    };
  `);
  await assert.rejects(run("sendApplyWithRetry(42, { type: 'APPLY_JOB', job: { job_id: '1' } }, 1)"), /Message port closed/);
  assert.equal(run('commands'), 3);
});

// --- auto-submit toggle plumbing: START_APPLY { allowSubmit } -> apply payload ----------------
// allowSubmit is a tri-state passed through as-is; each content adapter picks its own default when
// it is absent (LinkedIn submits unless explicitly false, Indeed only when explicitly true).
test('START_APPLY passes allowSubmit through verbatim (absent / true / false)', async () => {
  const absent = harness();
  absent.state.jobs = [{ job_id: '1' }];
  await absent.run("startManualApplication({ job: { job_id: '1' } })");
  assert.equal(absent.state.applicationAllowSubmit, undefined);

  const on = harness();
  on.state.jobs = [{ job_id: '1' }];
  await on.run("startManualApplication({ job: { job_id: '1' }, allowSubmit: true })");
  assert.equal(on.state.applicationAllowSubmit, true);

  const off = harness();
  off.state.jobs = [{ job_id: '1' }];
  await off.run("startManualApplication({ job: { job_id: '1' }, allowSubmit: false })");
  assert.equal(off.state.applicationAllowSubmit, false);
});

test('the apply + resume payloads carry allowSubmit from storage verbatim', async () => {
  const { state, run } = harness({ stubStartApplication: false });
  await run(`
    openApplicationTab = async () => 42;
    waitForContentReady = async () => {};
    var payloads = [];
    sendApplyWithRetry = async (tabId, payload) => { payloads.push(payload); return { ok: true }; };
  `);
  // Nothing stored -> allowSubmit is left undefined (the adapter decides per platform).
  await run("startApplication({ job_id: '1' }, {})");
  assert.equal(run('payloads[0].type'), 'APPLY_JOB');
  assert.equal(run('payloads[0].allowSubmit'), undefined);
  // Explicitly off -> false flows through (LinkedIn then stops at review).
  state.applicationAllowSubmit = false;
  await run("startApplication({ job_id: '1' }, {})");
  assert.equal(run('payloads[1].allowSubmit'), false);
  // Explicitly on -> true, and a page reload resumes with the same value.
  state.applicationAllowSubmit = true;
  state.applicationState = { status: 'filling', job: { job_id: '1', url: 'https://smartapply.indeed.com/x' } };
  await run("resumeApplication()");
  assert.equal(run('payloads[2].type'), 'RESUME_APPLY');
  assert.equal(run('payloads[2].allowSubmit'), true);
});

// --- platform resolution: an Indeed job must resolve the Indeed adapter (not LinkedIn) -----------
test('an Indeed job resolves the Indeed adapter, so apply does not fail with a LinkedIn-URL error', () => {
  const { run } = harness();
  // Tagged platform, and platform inferred from the URL, both resolve to Indeed.
  assert.equal(run("platformForJob({ platform: 'indeed', url: 'x' })"), 'indeed');
  assert.equal(run("platformForJob({ url: 'https://in.indeed.com/viewjob?jk=abc' })"), 'indeed');
  // LinkedIn / unknown still resolve as before.
  assert.equal(run("platformForJob({ url: 'https://www.linkedin.com/jobs/view/1' })"), 'linkedin');
  assert.equal(run("platformForJob({})"), 'linkedin');
  // The compacted Indeed job keeps an Indeed URL that passes the Indeed adapter's isJobUrl —
  // exactly the check openApplicationTab makes before opening the apply tab.
  const job = run("compactJob({ job_id: 'abc', url: 'https://in.indeed.com/viewjob?jk=abc' })");
  assert.equal(job.platform, 'indeed');
  assert.equal(run(`getAdapter('indeed').isJobUrl(${JSON.stringify(job.url)})`), true);
});
