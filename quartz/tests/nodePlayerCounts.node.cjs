const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { survey } = require('../scripts/nodePlayerCounts.js');

async function fixture(ids, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'player-counts-'));
  try { for (const id of ids) fs.mkdirSync(path.join(dir, String(id))); await fn(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const response = n => ({ statusPing: { verdict: 'SUCCESS', detail: { playersOnline: n, description: 'SECRET', sample: [{name:'PLAYER'}] } } });

test('online zero, stopped, and unknown remain distinct and do not leak status details', async () => fixture([1,2,3,4], async directory => {
  const states = {1:'true',2:'false',3:'starting',4:'true'};
  const result = await survey({ directory, getState: id => states[id], probe: async (_, port) => port === 10001 ? response(0) : response(null) });
  assert.deepEqual(result.servers.map(x => [x.status,x.count]), [['online',0],['stopped',null],['unknown',null],['unknown',null]]);
  assert.equal(result.totalPlayers, null); assert.equal(result.complete, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|PLAYER/);
}));
test('total sums advertised counts and stopped slots only when all are known', async () => fixture([1,2,3], async directory => {
  const result = await survey({directory, getState: id => id === '2' ? 'false' : 'true', probe: async (_, port) => response(port === 10001 ? 3 : 4)});
  assert.equal(result.totalPlayers, 7); assert.equal(result.complete, true);
}));
test('failed probes, missing state and state changes remain unknown', async () => fixture([1,2,3], async directory => {
  let reads = 0;
  const result = await survey({directory, getState: id => id === '1' ? null : id === '2' ? 'true' : (++reads === 1 ? 'true' : 'stopping'), probe: async (_, port) => { if (port === 10002) throw Error('fail'); return response(9); }});
  assert.ok(result.servers.every(x => x.status === 'unknown')); assert.equal(result.totalPlayers, null);
}));
test('pagination never presents a partial total and concurrency is bounded', async () => fixture(Array.from({length:101}, (_, i) => i), async directory => {
  let active = 0, max = 0;
  const result = await survey({directory, getState: () => 'true', probe: async () => { active++; max = Math.max(max, active); await new Promise(r => setTimeout(r, 1)); active--; return response(1); }});
  assert.equal(result.servers.length, 100); assert.equal(result.nextOffset, 100); assert.equal(result.totalPlayers, null); assert.ok(max <= 5);
  const last = await survey({directory, offset: 100, getState: () => 'false'});
  assert.equal(last.servers.length, 1); assert.equal(last.totalPlayers, null);
  await assert.rejects(survey({directory, offset: '-1', getState: () => 'false'}), /invalid_offset/);
}));
