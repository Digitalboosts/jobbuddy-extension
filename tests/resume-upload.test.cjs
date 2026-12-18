const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { File } = require('node:buffer');

function background(fetch) {
  const event = { addListener() {} };
  const context = vm.createContext({
    importScripts() {}, console, fetch, URL, Blob, Uint8Array, btoa, Date,
    chrome: { runtime: { onInstalled: event, onMessage: event, onMessageExternal: event },
      action: { onClicked: event }, alarms: { onAlarm: event } }
  });
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), context);
  return code => vm.runInContext(code, context);
}

const backend = { apiBaseUrl: 'http://api.example/ehatech/jobpilot', token: 'test-token' };

test('downloads last uploaded URL, preserving signed query, excluding generated and profile URLs', async () => {
  const calls = [];
  const signed = 'https://storage.example/latest.pdf?sig=a%2Bb%3D&sv=1';
  const run = background(async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1) return Response.json({
      resume_information: { linkedin: 'https://linkedin.com/in/example' },
      generated_resume_urls: ['https://storage.example/generated.pdf'],
      uploaded_resume_urls: ['https://storage.example/old.pdf', signed]
    });
    return new Response('%PDF-1.7\nresume', { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  const file = await run(`fetchBackendResumeFile(${JSON.stringify(backend)})`);
  assert.equal(calls[0].url, 'http://api.example/ehatech/jobpilot/resume/');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token');
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[1].url, signed);
  assert.equal(calls[1].options.headers.Authorization, undefined);
  assert.equal(file.name, 'latest.pdf');
  assert.equal(file.type, 'application/pdf');
  assert.match(file.dataUrl, /^data:application\/pdf;base64,JVBER/);
});

test('missing uploaded resume fails instead of selecting another URL', async () => {
  const run = background(async () => Response.json({ uploaded_resume_urls: [], generated_resume_urls: ['https://example.com/generated.pdf'] }));
  await assert.rejects(run(`fetchBackendResumeFile(${JSON.stringify(backend)})`), /uploaded_resume_urls/);
});

test('same-origin resume download retains backend authentication', async () => {
  let calls = 0;
  const run = background(async (url, options) => {
    if (++calls === 1) return Response.json({ uploaded_resume_urls: ['/media/latest.docx'] });
    assert.equal(url, 'http://api.example/media/latest.docx');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    return new Response('docx-data', { headers: { 'Content-Type': 'application/octet-stream' } });
  });
  assert.equal((await run(`fetchBackendResumeFile(${JSON.stringify(backend)})`)).type,
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
});

test('rejects expired links and HTML login responses', async () => {
  for (const result of [new Response('', { status: 403 }), new Response('<html>Login</html>', { headers: { 'Content-Type': 'text/html' } })]) {
    let calls = 0;
    const run = background(async () => ++calls === 1 ? Response.json({ uploaded_resume_urls: ['https://storage.example/resume.pdf'] }) : result);
    await assert.rejects(run(`fetchBackendResumeFile(${JSON.stringify(backend)})`), /download failed|error\/login/);
  }
});

test('fetchTailoredResumeFile downloads a signed tailored URL directly, without the bearer token', async () => {
  const signed = 'https://storage.example/tailored/abc.pdf?sig=x%2By';
  let calls = 0;
  const run = background(async (url, options) => {
    calls++;
    assert.equal(url, signed, 'should download the tailored file directly (no /resume/ list call)');
    assert.equal(options.headers.Authorization, undefined, 'a cross-origin signed URL must not get the token');
    return new Response('%PDF-1.7\ntailored', { headers: { 'Content-Type': 'application/pdf' } });
  });
  const file = await run(`fetchTailoredResumeFile(${JSON.stringify(signed)}, ${JSON.stringify(backend)})`);
  assert.equal(calls, 1);
  assert.equal(file.name, 'abc.pdf');
  assert.equal(file.type, 'application/pdf');
  assert.match(file.dataUrl, /^data:application\/pdf;base64,JVBER/);
});

test('fetchTailoredResumeFile keeps auth for a same-origin tailored path and names extension-less files', async () => {
  const run = background(async (url, options) => {
    assert.equal(url, 'http://api.example/media/tailored/42');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    return new Response('%PDF', { headers: { 'Content-Type': 'application/pdf' } });
  });
  const file = await run(`fetchTailoredResumeFile('/media/tailored/42', ${JSON.stringify(backend)})`);
  assert.equal(file.name, 'tailored-resume.pdf');
  assert.equal(file.type, 'application/pdf');
});

test('fetchTailoredResumeFile rejects an expired signed link (so the caller can fall back)', async () => {
  const run = background(async () => new Response('', { status: 403 }));
  await assert.rejects(
    run(`fetchTailoredResumeFile('https://storage.example/tailored/abc.pdf', ${JSON.stringify(backend)})`),
    /download failed/
  );
});

function content(response) {
  const context = vm.createContext({
    console: { log() {} }, location: { href: 'https://www.linkedin.com/jobs/view/1/' },
    chrome: { runtime: { sendMessage: async () => response, onMessage: { addListener() {} } } },
    setTimeout: resolve => resolve(), File, Uint8Array, atob, Event,
    DataTransfer: class {
      files = [];
      items = { add: file => this.files.push(file) };
    }
  });
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  vm.runInContext(`activeApplication = { answers: { jobpilot_resume_file: { dataUrl: 'data:application/pdf;base64,b2xk' } } };`, context);
  return { context, run: code => vm.runInContext(code, context) };
}

test('uploads backend resume through file input and ignores old manual answer', async () => {
  const file = { name: 'latest.pdf', type: 'application/pdf', dataUrl: 'data:application/pdf;base64,JVBERi0xLjc=' };
  const { context, run } = content({ ok: true, file });
  const events = [];
  context.input = { getAttribute: () => null, dispatchEvent: event => events.push(event.type) };
  run('findResumeFileInput = async () => input;');
  await run("ensureBackendResume({ innerText: 'Resume: Upload resume PDF' })");
  assert.equal(context.input.files[0].name, 'latest.pdf');
  assert.equal(await context.input.files[0].text(), '%PDF-1.7');
  assert.deepEqual(events, ['input', 'change']);
  assert.equal(run('activeApplication.resumeApplied'), true);
});

test('backend failure produces an error, never a manual resume question', async () => {
  const { run } = content({ ok: false, error: 'Resume download failed (403)' });
  await assert.rejects(run("ensureBackendResume({ innerText: 'Resume: Upload resume PDF' })"), /403/);
  assert.notEqual(run('activeApplication.resumeApplied'), true);
});

test('supports nested uploaded URLs and timestamped newest records', () => {
  const run = background();
  assert.equal(run(`latestUploadedResumeUrl({ resume_information: { uploaded_resume_urls: ['old.pdf', 'latest.pdf'] } })`), 'latest.pdf');
  assert.equal(run(`latestUploadedResumeUrl({ uploaded_resume_urls: [
    { url: 'latest.pdf', uploaded_at: '2026-09-23T10:00:00Z' },
    { url: 'old.pdf', uploaded_at: '2026-09-18T10:00:00Z' }
  ] })`), 'latest.pdf');
});

function uploadFixture({ modalInputs = [], portalInputs = [], shadowInputs = [] } = {}) {
  const root = inputs => ({
    querySelectorAll(selector) { return selector === "input[type='file']" ? inputs : []; },
    contains(input) { return inputs.includes(input); }
  });
  const modal = root(modalInputs);
  const shadow = root(shadowInputs);
  const document = root([...modalInputs, ...portalInputs]);
  const query = document.querySelectorAll;
  document.querySelectorAll = selector => selector === '*' && shadowInputs.length
    ? [{ shadowRoot: shadow }] : query(selector);
  return { modal, document };
}
function uploadInput(id, accept = '.pdf,.doc,.docx') {
  return { id, accept, name: '', getAttribute: () => null, closest: () => null };
}

test('finds hidden resume input outside modal and ignores cover letter', () => {
  const resume = uploadInput('jobs-document-upload-file-upload-resume');
  const cover = uploadInput('cover-letter-file');
  const { context, run } = content({});
  Object.assign(context, uploadFixture({ modalInputs: [cover], portalInputs: [resume] }));
  assert.equal(run('resumeFileInput(modal)'), resume);
});

test('finds resume input inside open shadow root', () => {
  const resume = uploadInput('resume-upload');
  const { context, run } = content({});
  Object.assign(context, uploadFixture({ shadowInputs: [resume] }));
  assert.equal(run('resumeFileInput(modal)'), resume);
});

test('does not choose between unrelated or ambiguous file inputs', () => {
  const { context, run } = content({});
  Object.assign(context, uploadFixture({ portalInputs: [uploadInput('cover-letter'), uploadInput('profile-photo', 'image/*')] }));
  assert.equal(run('resumeFileInput(modal)'), null);
  Object.assign(context, uploadFixture({ portalInputs: [uploadInput('document-one'), uploadInput('document-two')] }));
  assert.equal(run('resumeFileInput(modal)'), null);
});

test('waits for delayed file input even without an Upload button', async () => {
  const { context, run } = content({});
  context.expected = uploadInput('resume-upload');
  run(`
    let polls = 0;
    findApplyModal = () => null;
    resumeUploadControl = () => null;
    resumeFileInput = () => ++polls === 3 ? expected : null;
  `);
  assert.equal(await run('findResumeFileInput({}, 4)'), context.expected);
});

test('clicks Upload resume and takes the file input it opens, without showing the file picker', async () => {
  // LinkedIn's resume and cover letter inputs with no id, name or label to tell them apart.
  const resume = uploadInput('');
  resume.matches = selector => selector === "input[type='file']";
  const { context, run } = content({});
  const listeners = new Set();
  let prevented = false;
  context.MouseEvent = class { constructor(type) { this.type = type; } };
  context.window = { addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn) };
  // LinkedIn's button handler calls click() on its hidden file input.
  context.control = {
    scrollIntoView() {}, dispatchEvent() {},
    click: () => listeners.forEach(fn => fn({ target: resume, composedPath: () => [resume], preventDefault: () => { prevented = true; } }))
  };
  run('findApplyModal = () => null; resumeUploadControl = () => control; resumeFileInput = () => null;');
  assert.equal(await run('findResumeFileInput({}, 2)'), resume);
  assert.equal(prevented, true);
  assert.equal(listeners.size, 0);
});

function uploadControl({ htmlFor = '', parentElement = null } = {}) {
  return { htmlFor, parentElement, getAttribute: () => null, querySelector: () => null };
}

test('follows the Upload resume label to its input when resume and cover letter inputs look alike', () => {
  const resume = uploadInput('ember-201');
  const cover = uploadInput('ember-305');
  const { context, run } = content({});
  const fixture = uploadFixture({ modalInputs: [cover, resume] });
  fixture.document.getElementById = id => [cover, resume].find(input => input.id === id) || null;
  context.control = uploadControl({ htmlFor: 'ember-201' });
  Object.assign(context, fixture);
  for (const input of [cover, resume]) input.matches = selector => selector === "input[type='file']";
  run('resumeUploadControl = () => control;');
  assert.equal(run('resumeFileInput(modal)'), resume);
});

test('takes the single file input next to the Upload resume button', () => {
  const resume = uploadInput('ember-201');
  const cover = uploadInput('ember-305');
  for (const input of [cover, resume]) input.matches = selector => selector === "input[type='file']";
  const { context, run } = content({});
  const fixture = uploadFixture({ modalInputs: [cover, resume] });
  const section = { querySelectorAll: () => [resume], parentElement: fixture.modal };
  fixture.modal.parentElement = null;
  context.control = uploadControl({ parentElement: section });
  Object.assign(context, fixture);
  run('resumeUploadControl = () => control;');
  assert.equal(run('resumeFileInput(modal)'), resume);
});
