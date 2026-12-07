const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function harness(ids, start = 0) {
  const collected = [];
  const updates = [];
  const context = vm.createContext({
    console: { log() {}, error() {} }, URL,
    location: { href: `https://www.linkedin.com/jobs/search/?keywords=Developer&start=${start}` },
    chrome: { runtime: { sendMessage: async message => { if (message.type === 'JOBS_UPDATED') updates.push(message); }, onMessage: { addListener() {} } } },
    cards: ids.map(id => ({ dataset: { jobId: String(id) }, querySelector: () => null })),
    collected
  });
  // Loaded in manifest order: content.js uses shared.js helpers.
  vm.runInContext(fs.readFileSync('shared.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('content.js', 'utf8'), context);
  vm.runInContext(`
    buildSearchUrl = search => 'https://www.linkedin.com/jobs/search/?keywords=' + search.term;
    waitForCards = async () => cards;
    loadAllCards = async () => cards;
    collectCard = async card => { collected.push(card.dataset.jobId); return { job_id: card.dataset.jobId }; };
  `, context);
  return { context, collected, updates, run: config => vm.runInContext(`collect(${JSON.stringify(config)})`, context) };
}
const searches = [{ term: 'Developer', maxPages: 2, maxJobs: 25 }];

test('limit 5 stops after five details without navigating to page two', async () => {
  const { collected, updates, context, run } = harness(Array.from({ length: 25 }, (_, i) => i + 1));
  const result = await run({ searches, maxTotalJobs: 5 });
  assert.equal(result.limitReached, true);
  assert.equal(collected.length, 5);
  assert.equal(updates.at(-1).jobs.length, 5);
  assert.equal(updates.at(-1).runState.status, 'completed');
  assert.match(context.location.href, /start=0$/);
});

test('page reload uses previous unique IDs and only collects remaining budget', async () => {
  const { collected, run } = harness([3, 4, 5, 6, 7], 25);
  const result = await run({ searches, maxTotalJobs: 5, collectedJobIds: ['1', '2', '3'] });
  assert.deepEqual(collected, ['4', '5']);
  assert.equal(result.limitReached, true);
});

test('duplicate cards do not consume the unique job limit', async () => {
  const { collected, run } = harness([1, 1, 2, 3, 4, 5, 6]);
  await run({ searches, maxTotalJobs: 5 });
  assert.deepEqual(collected, ['1', '2', '3', '4', '5']);
});

test('total limit stops later searches and an already-full run does no collection', async () => {
  const { context, collected, run } = harness([1, 2, 3]);
  await run({ searches: [...searches, { term: 'Other' }], maxTotalJobs: 2 });
  assert.deepEqual(collected, ['1', '2']);
  assert.match(context.location.href, /keywords=Developer/);
  const full = harness([3, 4]);
  await full.run({ searches, maxTotalJobs: 2, collectedJobIds: ['1', '2'] });
  assert.equal(full.collected.length, 0);
});

test('a search redirected to /jobs/search-results/ is collected without navigating again', async () => {
  const { context, collected, run } = harness([1, 2]);
  const href = 'https://www.linkedin.com/jobs/search-results/?keywords=Developer&origin=JOB_SEARCH_PAGE_JOB_FILTER';
  context.location.href = href;
  const result = await run({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }] });
  assert.equal(result.navigating, undefined);
  assert.deepEqual(collected, ['1', '2']);
  assert.equal(context.location.href, href);
});

test('a job page is still not treated as the search page', async () => {
  const { context, run } = harness([1]);
  context.location.href = 'https://www.linkedin.com/jobs/view/1/?keywords=Developer';
  const result = await run({ searches });
  assert.equal(result.navigating, true);
  assert.match(context.location.href, /\/jobs\/search\//);
});

test('a page without readable job cards fails with a message', async () => {
  const { updates, run } = harness([]);
  const result = await run({ searches: [{ term: 'Developer', maxPages: 1, maxJobs: 25 }] });
  assert.equal(result.ok, false);
  assert.match(result.error, /No jobs could be read/);
  assert.equal(updates.length, 0);
});

test('an empty later page after earlier jobs still completes normally', async () => {
  const { updates, run } = harness([], 25);
  const result = await run({ searches, collectedJobIds: ['1'] });
  assert.equal(result.ok, true);
  assert.equal(updates.at(-1).runState.status, 'completed');
});
