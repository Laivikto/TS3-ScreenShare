'use strict';
// Run with Node. The guest must already have its site partition when src is set.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { siteForUrl } = require('../../app-linux/lib/relay-config');
const read = file => fs.readFileSync(path.join(__dirname, '../../app-linux', file), 'utf8');
assert.doesNotMatch(read('relay-shell.html'), /<webview[^>]*\b(?:partition|src)\s*=/i);
for (const showBar of [true, false]) {
  const site = siteForUrl('https://relay.example.com/');
  const url = site.url + (showBar ? '' : '#watch=' + 'A'.repeat(32));
  const writes = [];
  const view = { setAttribute: (name, value) => writes.push([name, value]) };
  let init;
  vm.runInNewContext(read('relay-shell.js'), {
    window: { relayShell: { onInit(fn) { init = fn; }, onAddress() {} } },
    document: { getElementById: id => id === 'view' ? view : { addEventListener() {}, classList: { toggle() {} } } }
  });
  init({ showBar, url, partition: 'persist:relay' });
  assert.deepEqual(writes, []);
  init({ showBar, url, partition: site.partition });
  assert.deepEqual(writes, [['partition', site.partition], ['src', url]]);
}
console.log('PASS relay partition before navigation for sharer and viewer');
