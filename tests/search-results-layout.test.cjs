const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

// LinkedIn's /jobs/search-results/ layout: generated class names, no data-job-id and no
// .jobs-search__job-details--container. Cards are found from the job links alone.
function harness(jobs, { descriptionDelay = 0 } = {}) {
  const dom = new JSDOM(`<main><div class="x1"><div class="x2">${jobs.map(job =>
    `<div class="c9"><div class="c8"><a href="https://www.linkedin.com/jobs/view/${job.id}/?trk=x"><p>${job.title}</p></a>
      <p>${job.company}</p><button aria-label="Dismiss ${job.title} job">x</button></div></div>`).join('')}</div>
    <section class="d1"><h1></h1><div class="d2"><h2>About the job</h2><div class="d3"></div></div>
    <a class="d4" href="">Apply</a></section></div></main>`);
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  const updates = [];
  const dismissed = [];
  const context = vm.createContext({
    console: { log() {}, error() {}, warn() {} }, URL, document, window: dom.window, setTimeout,
    location: { href: 'https://www.linkedin.com/jobs/search-results/?keywords=Developer' },
    chrome: { runtime: { sendMessage: async message => { if (message.type === 'JOBS_UPDATED') updates.push(message); }, onMessage: { addListener() {} } } }
  });
  for (const job of jobs) {
    const link = document.querySelector(`a[href*='/jobs/view/${job.id}/']`);
    link.closest('.c9').querySelector('button').addEventListener('click', () => dismissed.push(job.id));
    link.addEventListener('click', event => {
      event.preventDefault();
      context.location.href = `https://www.linkedin.com/jobs/search-results/?keywords=Developer&currentJobId=${job.id}`;
      document.querySelector('h1').textContent = job.title;
      // Real LinkedIn fills the title/URL first and the description body a beat later; descriptionDelay
      // models that lag so the "wait for the description" path can be exercised.
      const fillDescription = () => {
        document.querySelector('.d3').textContent = `We are hiring a ${job.title} with 3+ years of experience building web applications at scale.`;
      };
      if (descriptionDelay) setTimeout(fillDescription, descriptionDelay);
      else fillDescription();
      document.querySelector('.d4').href = `https://www.linkedin.com/jobs/view/${job.id}/apply/?openSDUIApplyFlow=true`;
    });
  }
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  vm.runInContext('loadAllCards = async maxJobs => findCards().slice(0, maxJobs);', context);
  return { updates, dismissed, run: code => vm.runInContext(code, context) };
}

const jobs = [
  { id: 4101, title: 'Frontend Developer', company: 'Acme' },
  { id: 4102, title: 'Backend Developer', company: 'Globex' },
  { id: 4103, title: 'Python Developer', company: 'Initech' }
];

test('finds one card per job in the search-results layout, without the detail pane', () => {
  const { run } = harness(jobs);
  // The detail pane links to the open job too; it must not count as a card.
  run(`document.querySelector('.d4').href = 'https://www.linkedin.com/jobs/view/4101/apply/'`);
  assert.equal(run('findCards().map(cardJobId).join(",")'), '4101,4102,4103');
});

test('collects jobs from the search-results layout and never clicks Dismiss', async () => {
  const { updates, dismissed, run } = harness(jobs);
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.ok, true);
  const collected = JSON.parse(JSON.stringify(updates.at(-1).jobs));
  assert.deepEqual(collected.map(job => job.job_id), ['4101', '4102', '4103']);
  assert.equal(collected[1].title, 'Backend Developer');
  assert.match(collected[1].description, /Backend Developer with 3\+ years/);
  assert.equal(collected[1].collection_status, 'collected');
  assert.deepEqual(dismissed, []);
});

test('waits for a late-rendering description instead of marking the job partial', async () => {
  // The detail URL/title appear on click but the description body lands ~1.2s later; the collector
  // must poll for it rather than reading an empty description and settling for "partial".
  const { updates, run } = harness(jobs, { descriptionDelay: 1200 });
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.ok, true);
  const collected = JSON.parse(JSON.stringify(updates.at(-1).jobs));
  for (const job of collected) {
    assert.match(job.description, /with 3\+ years/);
    assert.equal(job.collection_status, 'collected');
  }
});

// Markup as LinkedIn served it on 2026-12-07: no job links in the list, the ID only in
// componentkey="job-card-component-ref-<id>", the title doubled by a screen-reader copy, and a
// detail pane known only by its "About the job" heading and Easy Apply button.
function componentKeyHarness(jobs) {
  const dom = new JSDOM(`<main><div componentkey="SearchResultsMainContent" data-testid="lazy-column">${jobs.map(job =>
    `<div><div componentkey="job-card-component-ref-${job.id}"><div role="button" tabindex="0" componentkey="job-card-component-ref-${job.id}">
      <p><span>Selected, ${job.title} </span><span aria-hidden="true">${job.title} </span></p>
      <p>${job.company}</p><p>${job.location}</p><p>Posted 3 hours ago</p><p>·</p><p>Easy Apply</p></div></div></div>`).join('')}</div>
    <div data-testid="lazy-column"><div class="top"><button aria-label="Easy Apply to this job">Easy Apply</button></div>
    <div><h2>About the job</h2><div class="desc"></div></div></div></main>`);
  const { document } = dom.window;
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  const updates = [];
  const context = vm.createContext({
    console: { log() {}, error() {}, warn() {} }, URL, document, window: dom.window, setTimeout,
    location: { href: 'https://www.linkedin.com/jobs/search-results/?keywords=Developer' },
    chrome: { runtime: { sendMessage: async message => { if (message.type === 'JOBS_UPDATED') updates.push(message); }, onMessage: { addListener() {} } } }
  });
  for (const job of jobs) {
    document.querySelector(`[role='button'][componentkey='job-card-component-ref-${job.id}']`).addEventListener('click', () => {
      context.location.href = `https://www.linkedin.com/jobs/search-results/?keywords=Developer&currentJobId=${job.id}`;
      document.querySelector('.desc').textContent = `${job.company} is hiring a ${job.title} with 3+ years of experience building web applications at scale.`;
    });
  }
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  vm.runInContext('loadAllCards = async maxJobs => findCards().slice(0, maxJobs);', context);
  return { updates, run: code => vm.runInContext(code, context) };
}

test('reads jobs whose ID is only in componentkey, with clean titles', async () => {
  const { updates, run } = componentKeyHarness([
    { id: 4497791829, title: 'Software Engineer I', company: 'Data Eminence', location: 'India (Remote)' },
    { id: 4496414586, title: 'Full Stack Engineer', company: 'Akoni Technologies', location: 'Bengaluru (Remote)' }
  ]);
  assert.equal(run('findCards().map(cardJobId).join(",")'), '4497791829,4496414586');
  const result = await run(`collect({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }], delayMs: 1 })`);
  assert.equal(result.ok, true);
  const collected = JSON.parse(JSON.stringify(updates.at(-1).jobs));
  assert.deepEqual(collected.map(job => [job.job_id, job.title, job.company, job.location]), [
    ['4497791829', 'Software Engineer I', 'Data Eminence', 'India (Remote)'],
    ['4496414586', 'Full Stack Engineer', 'Akoni Technologies', 'Bengaluru (Remote)']
  ]);
  assert.match(collected[1].description, /Akoni Technologies is hiring a Full Stack Engineer/);
  assert.equal(collected[1].collection_status, 'collected');
});
