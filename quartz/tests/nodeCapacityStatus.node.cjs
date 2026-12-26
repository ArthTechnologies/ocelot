const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cap = require('../scripts/nodeCapacityStatus.js');
const dashboard = require('../scripts/dashboardCapacity.js');
const { countCapacityServers } = require('../scripts/staffCloneSlots.js');
const readJSON = f => JSON.parse(fs.readFileSync(f));

test('below, at and above capacity', () => {
  let r = cap.evaluate(8, 7);
  assert.deepEqual([r.status, r.atCapacity, r.overCapacity, r.maxServers, r.numServers], ['ok', false, false, 8, 7]);
  r = cap.evaluate(8, 8);
  assert.deepEqual([r.status, r.atCapacity, r.overCapacity], ['at_capacity', true, false]);
  r = cap.evaluate(8, 21);
  assert.deepEqual([r.status, r.atCapacity, r.overCapacity, r.overBy], ['over_capacity', true, true, 13]);
});

test('missing, invalid or unavailable data is unknown, never ok', () => {
  for (const max of [undefined, null, NaN, 0, -3, 8.5, {}, '8']) {
    const r = cap.evaluate(max, 3);
    assert.equal(r.status, 'unknown', String(max));
    assert.equal(r.atCapacity, null); assert.equal(r.overCapacity, null);
  }
  for (const num of [null, undefined, -1, 1.5, NaN, '4']) assert.equal(cap.evaluate(8, num).status, 'unknown');
});

function fixture(fn) {
  const cwd = process.cwd(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ocelot-cap-'));
  try { process.chdir(tmp); fn(); } finally { process.chdir(cwd); fs.rmSync(tmp, { recursive: true, force: true }); }
}
const mk = (id, json) => { fs.mkdirSync(`servers/${id}`, { recursive: true }); if (json) fs.writeFileSync(`servers/${id}/server.json`, JSON.stringify(json)); };
const status = max => cap.survey({ config: { maxServers: max }, fsModule: fs, readJSON, agentCount: countCapacityServers });

test('status matches the dashboard /info/capacity calculation where the agent count differs', () => {
  fixture(() => {
    fs.mkdirSync('accounts');
    mk(1, { id: 1 }); mk(2, { id: 2 });
    mk(3, { id: 3, adminServer: true });                  // dashboard skips, agent counts
    mk(4, { id: 4, adminServer: true, staffClone: true }); // both skip
    mk(5);                                                // no server.json: both count
    const dash = dashboard.compute({ fs, readJSON, maxServers: '3' });
    const agent = countCapacityServers(fs);
    assert.equal(dash.numServers, 3); assert.equal(agent, 4); // methods differ
    let r = status('3');
    assert.equal(r.numServers, dash.numServers); assert.equal(r.atCapacity, dash.atCapacity);
    assert.equal(r.agentNumServers, 4); assert.equal(r.status, 'at_capacity');
    // dashboard not at capacity at max 4 even though the agent count (4) would say at capacity
    r = status('4'); assert.equal(dash.numServers >= 4, false);
    assert.deepEqual([r.status, r.atCapacity, r.numServers], ['ok', false, 3]);
    r = status('2'); assert.deepEqual([r.status, r.overCapacity, r.overBy], ['over_capacity', true, 1]);
  });
});

test('failure cases report unknown', () => {
  fixture(() => {
    assert.equal(status('2').status, 'unknown'); // no servers dir
    assert.equal(status('2').unknownReasons[0], 'capacity_calculation_failed');
    mk(1, { id: 1 });
    assert.equal(status(undefined).status, 'unknown');
    assert.equal(status('abc').status, 'unknown');
    assert.equal(status('0').status, 'unknown');
    const r = cap.survey({ config: { maxServers: '2' }, fsModule: fs, readJSON, agentCount: () => { throw new Error('x'); } });
    assert.equal(r.status, 'ok'); assert.equal(r.agentNumServers, null);
  });
});

test('GET /info/capacity delegates to the shared calculation', () => {
  const src = fs.readFileSync(path.join(__dirname, '../routes/info.js'), 'utf8');
  assert.match(src, /dashboardCapacity\.js"\)\.compute/);
  assert.doesNotMatch(src, /folders\.push/);
});
