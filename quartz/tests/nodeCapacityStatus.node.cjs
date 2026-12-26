const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cap = require('../scripts/nodeCapacityStatus.js');
const { countCapacityServers } = require('../scripts/staffCloneSlots.js');

test('below, at and above capacity (string max as in config.txt)', () => {
  let r = cap.evaluate('8', 7);
  assert.deepEqual([r.status, r.atCapacity, r.overCapacity, r.maxServers, r.numServers], ['ok', false, false, 8, 7]);
  r = cap.evaluate('8', 8);
  assert.deepEqual([r.status, r.atCapacity, r.overCapacity], ['at_capacity', true, false]);
  r = cap.evaluate('8', 21);
  assert.deepEqual([r.status, r.atCapacity, r.overCapacity, r.overBy], ['over_capacity', true, true, 13]);
});

test('missing, invalid or unavailable data is unknown, never ok', () => {
  for (const max of [undefined, null, '', 'abc', '0', '-3', '8.5', NaN, 0, {}]) {
    const r = cap.evaluate(max, 3);
    assert.equal(r.status, 'unknown', String(max));
    assert.equal(r.atCapacity, null); assert.equal(r.overCapacity, null);
    assert.ok(r.unknownReasons.includes('max_servers_invalid'));
  }
  for (const num of [null, undefined, -1, 1.5, NaN, '4']) assert.equal(cap.evaluate('8', num).status, 'unknown');
});

test('survey uses the real server count, excludes staff clones, and reports unreadable servers dir as unknown', () => {
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-cap-'));
  try {
    process.chdir(tmp);
    assert.equal(cap.survey({ config: { maxServers: '2' }, fsModule: fs, count: countCapacityServers }).status, 'unknown');
    fs.mkdirSync('servers/1', { recursive: true }); fs.mkdirSync('servers/2'); fs.mkdirSync('servers/3');
    fs.writeFileSync('servers/3/server.json', JSON.stringify({ staffClone: true, adminServer: true }));
    let r = cap.survey({ config: { maxServers: '3' }, fsModule: fs, count: countCapacityServers });
    assert.deepEqual([r.numServers, r.status], [2, 'ok']);
    r = cap.survey({ config: { maxServers: '2' }, fsModule: fs, count: countCapacityServers });
    assert.deepEqual([r.numServers, r.status], [2, 'at_capacity']);
    r = cap.survey({ config: { maxServers: '1' }, fsModule: fs, count: countCapacityServers });
    assert.equal(r.status, 'over_capacity');
    assert.equal(cap.survey({ config: {}, fsModule: fs, count: countCapacityServers }).status, 'unknown');
    assert.equal(cap.survey({ config: { maxServers: '2' }, fsModule: fs, count: () => { throw new Error('x'); } }).status, 'unknown');
  } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
});
