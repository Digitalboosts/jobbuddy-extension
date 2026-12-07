const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function page(id) {
  const posted = [], listeners = [];
  const window = {
    postMessage(data, origin) { posted.push({ data, origin }); },
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); }
  };
  vm.runInContext(fs.readFileSync('announce.js', 'utf8'), vm.createContext({
    window, location: { origin: 'http://localhost:4028' }, chrome: { runtime: { id } }
  }));
  const send = (data, source = window) => listeners.forEach(fn => fn({ source, data }));
  return { posted, send, window };
}

test('announces its ID to the JobBuddy page on load and on request', () => {
  const { posted, send } = page('mmeipcjlldbkoeflhpnicelnabanpjie');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].data.type, 'JOBBUDDY_EXTENSION_ID');
  assert.equal(posted[0].data.id, 'mmeipcjlldbkoeflhpnicelnabanpjie');
  assert.equal(posted[0].origin, 'http://localhost:4028');
  send({ type: 'JOBBUDDY_EXTENSION_ID_REQUEST' });
  assert.equal(posted.length, 2);
  // Other messages and other frames are ignored.
  send({ type: 'SOMETHING_ELSE' });
  send({ type: 'JOBBUDDY_EXTENSION_ID_REQUEST' }, {});
  assert.equal(posted.length, 2);
});

test('runs only on the JobBuddy sites the extension accepts messages from', () => {
  const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
  const script = manifest.content_scripts.find(entry => entry.js.includes('announce.js'));
  assert.deepEqual(script.matches, manifest.externally_connectable.matches);
});
