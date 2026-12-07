const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');

// Each job: { id, title, company, footer, apply, opens }. `footer` is the card's footer text,
// `apply` the detail pane's apply area, and `opens: false` a card whose click LinkedIn ignores.
function harness(jobs) {
  const dom = new JSDOM(`<ul>${jobs.map(job =>
    `<li data-job-id="${job.id}"><a href="/jobs/view/${job.id}"><strong>${job.title}</strong></a><ul><li>${job.footer || 'Easy Apply'}</li></ul></li>`).join('')}</ul>
    <div class="jobs-search__job-details--container"><h1></h1><span class="jobs-unified-top-card__company-name"></span>
    <div class="jobs-s-apply"></div><div id="job-details"></div></div>`);
  const { document } = dom.window;
  // jsdom has no layout: every element counts as visible and innerText is its text.
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  Object.defineProperty(dom.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  const updates = [];
  const context = vm.createContext({
    console: { log() {}, error() {} }, URL, document, window: dom.window, setTimeout,
    location: { href: 'https://www.linkedin.com/jobs/search/?keywords=Developer&start=0' },
    chrome: { runtime: { sendMessage: async message => { if (message.type === 'JOBS_UPDATED') updates.push(message); }, onMessage: { addListener() {} } } }
  });
  for (const job of jobs) {
    const card = document.querySelector(`li[data-job-id="${job.id}"]`);
    card.scrollIntoView = () => {};
    // Opening a job shows it in the detail pane and in the URL, as LinkedIn does.
    card.querySelector('a').addEventListener('click', event => {
      event.preventDefault();
      if (job.opens === false) return;
      context.location.href = `https://www.linkedin.com/jobs/search/?keywords=Developer&start=0&currentJobId=${job.id}`;
      document.querySelector('h1').textContent = job.title;
      document.querySelector('.jobs-unified-top-card__company-name').textContent = job.company || 'Acme';
      document.querySelector('.jobs-s-apply').innerHTML = job.apply || '<button>Easy Apply</button>';
      document.querySelector('#job-details').textContent = `${job.title} role. Applied 2 years ago in machine learning.`;
    });
  }
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  vm.runInContext(`
    buildSearchUrl = search => 'https://www.linkedin.com/jobs/search/?keywords=' + search.term;
    waitForCards = async () => findCards();
    loadAllCards = async () => [...document.querySelectorAll('li[data-job-id]')];
  `, context);
  return { updates, run: config => vm.runInContext(`collect(${JSON.stringify(config)})`, context) };
}
const searches = [{ term: 'Developer', maxPages: 1, maxJobs: 25 }];
// Values made inside the vm context have another realm's prototype, so copy them out first.
const collected = updates => JSON.parse(JSON.stringify(updates.at(-1).jobs));
const ids = updates => collected(updates).map(job => String(job.job_id));
const config = extra => ({ searches, delayMs: 1, ...extra });

test('jobs marked Applied on the card or in the detail pane are not collected', async () => {
  const { updates, run } = harness([
    { id: 1, title: 'Frontend Developer' },
    { id: 2, title: 'Backend Developer', footer: 'Applied' },
    { id: 3, title: 'Applied Scientist', footer: 'Promoted' },
    { id: 4, title: 'Full Stack Developer', apply: '<span>Applied 3 days ago</span><a href="#">See application</a>' },
    { id: 5, title: 'Applied 3D Engineer' }
  ]);
  await run(config());
  assert.deepEqual(ids(updates), ['1', '3', '5']);
});

test('skipped applied jobs do not use the job limit', async () => {
  const { updates, run } = harness([
    { id: 1, title: 'Developer A', footer: 'Applied' },
    { id: 2, title: 'Developer B', apply: '<span>Applied an hour ago</span>' },
    { id: 3, title: 'Developer C' },
    { id: 4, title: 'Developer D' }
  ]);
  const result = await run(config({ maxTotalJobs: 2 }));
  assert.deepEqual(ids(updates), ['3', '4']);
  assert.equal(result.limitReached, true);
});

test('a job whose only button applies on the company site is not collected', async () => {
  const { updates, run } = harness([
    { id: 1, title: 'Developer A', apply: '<button aria-label="Apply to Developer A on company website">Apply</button>' },
    { id: 2, title: 'Developer B' }
  ]);
  await run(config());
  assert.deepEqual(ids(updates), ['2']);
});

test('one posting listed under several job IDs is collected once', async () => {
  const { updates, run } = harness([
    { id: 1, title: 'Full Stack Typescript Developer', company: 'Ten Mile Square' },
    { id: 2, title: 'Full Stack Typescript Developer', company: 'Ten Mile Square' },
    { id: 3, title: 'Full Stack Typescript Developer', company: 'Other Co' }
  ]);
  await run(config());
  assert.deepEqual(ids(updates), ['1', '3']);
});

test("a card whose click does not open its details never gets the previous job's details", async () => {
  const { updates, run } = harness([
    { id: 1, title: 'Full Stack Typescript Developer' },
    { id: 2, title: 'Data Engineer', opens: false }
  ]);
  await run(config());
  const [first, second] = collected(updates);
  assert.equal(first.title, 'Full Stack Typescript Developer');
  assert.equal(second.collection_status, 'error');
  assert.equal(second.title, 'Data Engineer');
  assert.equal(second.description ?? '', '');
});
