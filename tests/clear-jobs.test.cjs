const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function harness() {
  const state = {
    jobs: [{ job_id: '1', match: { score: 90 } }],
    runState: { status: 'running', collected: 1 },
    applicationState: { status: 'needs_answers', job: { job_id: '1' } },
    applicationTabId: 42,
    manualApplySession: { limit: 5, attempted: ['1'] },
    config: { maxTotalJobs: 5 }
  };
  const listeners = {};
  const event = key => ({ addListener(fn) { if (key) listeners[key] = fn; } });
  const stopped = [];
  const context = vm.createContext({
    importScripts() {}, console, setTimeout, clearTimeout,
    chrome: {
      runtime: { onInstalled: event(), onMessage: event('internal'), onMessageExternal: event('external') },
      action: { onClicked: event() }, alarms: { onAlarm: event(), async create() {} },
      tabs: { async sendMessage(id, message) { stopped.push(message.type); } },
      storage: { local: { async get() { return structuredClone(state); }, async set(value) { Object.assign(state, structuredClone(value)); } } }
    }
  });
  vm.runInContext(fs.readFileSync('background.js', 'utf8'), context);
  const send = (channel, message) => new Promise(resolve => listeners[channel](message, {}, resolve));
  return { state, stopped, send };
}

test('Clear Jobs stops a busy operation and clears persisted jobs, scores and counters', async () => {
  const { state, stopped, send } = harness();
  assert.equal((await send('external', { type: 'CLEAR_JOBS' })).ok, true);
  assert.deepEqual(state.jobs, []);
  assert.equal(state.runState.status, 'idle');
  assert.equal(state.applicationState.status, 'idle');
  assert.equal(state.manualApplySession, null);
  assert.ok(stopped.includes('STOP'));
});

test('late collection and match messages cannot restore cleared jobs', async () => {
  const { state, send } = harness();
  await send('external', { type: 'CLEAR_JOBS' });
  await send('internal', { type: 'JOBS_UPDATED', jobs: [{ job_id: '1' }], runState: { status: 'completed' } });
  await send('external', { type: 'SAVE_JOB_MATCHES', jobs: [{ job_id: '1', match: { score: 90 } }] });
  assert.deepEqual(state.jobs, []);
  assert.equal(state.runState.status, 'idle');
});

test('clear wins over a collection write already in progress', async () => {
  const { state, send } = harness();
  await Promise.all([
    send('internal', { type: 'JOBS_UPDATED', jobs: [{ job_id: '2' }], runState: { status: 'running' } }),
    send('external', { type: 'CLEAR_JOBS' })
  ]);
  assert.deepEqual(state.jobs, []);
  assert.equal(state.runState.status, 'idle');
});
