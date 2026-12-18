const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

// Indeed's /jobs search-results layout as served on in.indeed.com (verified against a saved page
// on 2026-12-14): each result is a .job_seen_beacon wrapping a .cardOutline[data-jk]; the title
// is an <a> inside <h2 class="jobTitle"> whose <span id="jobTitle-<jk>"> holds the visible text;
// company and location carry data-testid="company-name" / "text-location". Clicking a card opens
// the right-hand detail pane (#jobsearch-ViewjobPaneWrapper > #jobDescriptionText).
function harness(jobs, { href = 'https://in.indeed.com/jobs?q=Developer&l=India' } = {}) {
  const card = (job) => `
    <li><div class="job_seen_beacon"><div class="cardOutline tapItem result job_${job.jk}" data-jk="${job.jk}">
      ${job.easilyApply ? '<span class="iaLabel">Easily apply</span>' : ''}
      <h2 class="jobTitle"><a class="jcs-JobTitle" href="/rc/clk?jk=${job.jk}"><span id="jobTitle-${job.jk}">${job.title}</span></a></h2>
      <span data-testid="company-name">${job.company}</span>
      <div data-testid="text-location">${job.location}</div>
      ${job.salary ? `<div data-testid="attribute_snippet_testid salary-snippet-container">${job.salary}</div>` : ''}
      <span class="date">${job.posted || ''}</span>
    </div></div></li>`;

  const dom = new JSDOM(`<main class="is-i18n"><div id="jobsearch-Main"><div>
    <ul>${jobs.map(card).join('')}</ul>
    <div id="jobsearch-ViewjobPaneWrapper"><h1 data-testid="jobsearch-JobInfoHeader-title"></h1>
      <div id="jobDescriptionText"></div></div>
  </div></div></main>`);
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });

  const updates = [];
  const context = vm.createContext({
    console: { log() {}, error() {}, warn() {} }, URL, document, window: dom.window, setTimeout,
    location: { href },
    chrome: { runtime: { sendMessage: async message => { if (message.type === 'JOBS_UPDATED') updates.push(message); }, onMessage: { addListener() {} }, getManifest: () => ({ version: 'test' }) } }
  });

  // Clicking a card's title fills the shared detail pane with that job's description, like Indeed's
  // two-pane layout (the pane is reused, so the description changes in place on each click).
  for (const job of jobs) {
    document.querySelector(`#jobTitle-${job.jk}`).closest('a').addEventListener('click', () => {
      context.location.href = `${href}&vjk=${job.jk}`;
      document.querySelector('[data-testid="jobsearch-JobInfoHeader-title"]').textContent = job.title;
      document.querySelector('#jobDescriptionText').textContent =
        `${job.company} is hiring a ${job.title}. Requires 3+ years of experience building web applications.`;
      // The detail pane's apply action (reused across clicks): an off-site job reads "Apply on
      // company site", an Indeed-driven one reads "Apply now".
      const pane = document.querySelector('#jobsearch-ViewjobPaneWrapper');
      let apply = pane.querySelector('.test-apply-action');
      if (!apply) { apply = document.createElement('button'); apply.className = 'test-apply-action'; pane.appendChild(apply); }
      apply.textContent = job.companySite ? 'Apply on company site' : 'Apply now';
    });
  }

  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content-indeed.js', 'utf8'), context);
  return { updates, run: code => vm.runInContext(code, context) };
}

const jobs = [
  { jk: 'd146c03b583f487c', title: 'Python Developer', company: 'Root Admin', location: 'Remote', salary: '₹3,15,000 - ₹14,80,000 a year', posted: 'Just posted', easilyApply: true },
  { jk: '3bb30983b93608fc', title: 'QA Engineer', company: 'Adra Product Studio', location: 'Coimbatore, Tamil Nadu', salary: '₹20,000 - ₹30,000 a month', posted: '3 days ago', easilyApply: false },
  { jk: 'd5d84121f674af3e', title: 'Backend Developer', company: 'Initech', location: 'Bengaluru, Karnataka', posted: '2 weeks ago', easilyApply: true }
];

test('finds one Indeed card per result, keyed by data-jk', () => {
  const { run } = harness(jobs);
  assert.equal(run('indeedCards().map(cardJobId).join(",")'), jobs.map(j => j.jk).join(','));
});

test('collects Indeed jobs in the LinkedIn job-object shape', async () => {
  const { updates, run } = harness(jobs);
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.ok, true);
  assert.equal(result.count, 3);
  const collected = JSON.parse(JSON.stringify(updates.at(-1).jobs));
  assert.deepEqual(collected.map(job => [job.job_id, job.title, job.company, job.location]), [
    ['d146c03b583f487c', 'Python Developer', 'Root Admin', 'Remote'],
    ['3bb30983b93608fc', 'QA Engineer', 'Adra Product Studio', 'Coimbatore, Tamil Nadu'],
    ['d5d84121f674af3e', 'Backend Developer', 'Initech', 'Bengaluru, Karnataka']
  ]);
  // Every job is tagged with its platform, so the apply path resolves the Indeed adapter (not
  // LinkedIn) — otherwise apply fails with "Valid LinkedIn job URL not found".
  assert.ok(collected.every(job => job.platform === 'indeed'));
  // Canonical view URL on the current regional domain, from the job key.
  assert.equal(collected[0].url, 'https://in.indeed.com/viewjob?jk=d146c03b583f487c');
  // The detail pane's description is read on click, and marks the job fully collected.
  assert.match(collected[1].description, /Adra Product Studio is hiring a QA Engineer/);
  assert.equal(collected[1].collection_status, 'collected');
  // Card-level extras the LinkedIn shape doesn't have but downstream can use.
  assert.equal(collected[0].easily_apply, true);
  assert.equal(collected[1].easily_apply, false);
  assert.equal(collected[0].job_criteria, '₹3,15,000 - ₹14,80,000 a year');
  assert.equal(collected[2].posted_age_hours, 2 * 168);
});

test('drops "Apply on company site" jobs so the bot never brings them in', async () => {
  const mixed = [
    { jk: 'd146c03b583f487c', title: 'React Developer', company: 'Acme', location: 'Remote', easilyApply: true },
    { jk: '3bb30983b93608fc', title: 'Node Developer', company: 'Globex', location: 'Remote', companySite: true },
    { jk: 'd5d84121f674af3e', title: 'Go Developer', company: 'Initech', location: 'Remote', easilyApply: true },
  ];
  const { updates, run } = harness(mixed);
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.ok, true);
  // Only the two Indeed-driven jobs are collected; the off-site one is dropped entirely.
  assert.equal(result.count, 2);
  const collected = JSON.parse(JSON.stringify(updates.at(-1).jobs));
  assert.deepEqual(collected.map(job => job.job_id), ['d146c03b583f487c', 'd5d84121f674af3e']);
  assert.ok(!collected.some(job => job.company === 'Globex'), 'the company-site job must not be collected');
  // The collected jobs carry the external_apply flag as false.
  assert.ok(collected.every(job => job.external_apply === false));
});

test('navigates to the search page when not already on it, instead of collecting', async () => {
  const { updates, run } = harness(jobs, { href: 'https://in.indeed.com/viewjob?jk=abc' });
  const result = await run(`collect({ searches: [{ term: 'Developer', location: 'India', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.navigating, true);
  assert.equal(updates.length, 0);
  assert.equal(run('location.href'), 'https://in.indeed.com/jobs?q=Developer&l=India');
});

test('skips jobs already collected in a previous run', async () => {
  const { updates, run } = harness(jobs);
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1, collectedJobIds: ['d146c03b583f487c'] })`);
  assert.equal(result.ok, true);
  const collected = JSON.parse(JSON.stringify(updates.at(-1).jobs));
  assert.deepEqual(collected.map(job => job.job_id), ['3bb30983b93608fc', 'd5d84121f674af3e']);
});

test('reports a clear error, with diagnostics, when the page has no cards', async () => {
  const { run } = harness([]);
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.ok, false);
  assert.match(result.error, /No jobs could be read from Indeed/);
  assert.match(result.error, /beacons 0/);
});

// A blocking interstitial (e.g. the "Updates to our Terms of Service" modal) sits over the job list
// and leaves data-jk 0 / beacons 0 until it is dismissed. The collector should click a known safe
// dismiss control ("Accept Terms") and then read the jobs that were behind it.
test('dismisses a blocking Terms-of-Service modal, then reads the jobs behind it', async () => {
  const dom = new JSDOM(`<main class="is-i18n"><div id="jobsearch-Main">
    <div role="dialog" aria-modal="true" id="tos"><h2>Updates to our Terms of Service</h2>
      <button type="button">Accept Terms</button></div>
    <ul id="list"></ul>
  </div></main>`);
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  // Accepting the terms removes the modal and reveals a job card.
  document.querySelector('#tos button').addEventListener('click', () => {
    document.querySelector('#tos').remove();
    document.querySelector('#list').innerHTML =
      '<li><div class="job_seen_beacon"><div class="cardOutline" data-jk="d146c03b583f487c">' +
      '<h2 class="jobTitle"><a href="#"><span id="jobTitle-d146c03b583f487c">Python Developer</span></a></h2>' +
      '<span data-testid="company-name">Root Admin</span><div data-testid="text-location">Remote</div></div></div></li>';
  });
  const updates = [];
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, URL, document, window: dom.window, setTimeout,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    location: { href: 'https://in.indeed.com/jobs?q=Developer' },
    chrome: { runtime: { sendMessage: async (m) => { if (m.type === 'JOBS_UPDATED') updates.push(m); }, onMessage: { addListener() {} }, getManifest: () => ({ version: 'test' }) } },
  });
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content-indeed.js', 'utf8'), context);
  const result = await vm.runInContext(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`, context);
  assert.equal(result.ok, true);
  assert.equal(result.count, 1);
  assert.equal(updates.at(-1).jobs[0].job_id, 'd146c03b583f487c');
});
