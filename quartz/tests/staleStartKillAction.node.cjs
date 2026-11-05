const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStaleStartKillAction } = require('../scripts/staleStartKillAction');
const DAY = 86400000;

test('eligibility and execution recheck state and last log age', t => {
  const oldCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-kill-'));
  process.chdir(dir);
  t.after(() => { process.chdir(oldCwd); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync('servers/2/logs', { recursive: true });
  fs.writeFileSync('servers/2/server.json', JSON.stringify({ software: 'vanilla' }));
  fs.writeFileSync('servers/2/logs/latest.log', 'old');
  const now = Math.floor(Date.now() / 1000) * 1000;
  const setLog = (name, time) => fs.utimesSync(`servers/2/logs/${name}`, time / 1000, time / 1000);
  setLog('latest.log', now - DAY - 10000);
  let state = 'starting', killed = 0;
  const action = createStaleStartKillAction({ getState: () => state, kill: () => killed++ }, { now: () => now });
  const args = { serverId: '2' };
  assert.equal(action.preflight(args).ok, true);
  for (const value of ['true', 'false', 'installing', 'stopping', 'disconnected']) {
    state = value; assert.equal(action.preflight(args).ok, false, value);
  }
  state = 'starting';
  assert.equal(action.preflight({ serverId: '../2' }).ok, false);
  setLog('latest.log', now - DAY); assert.equal(action.preflight(args).ok, false);
  setLog('latest.log', now); assert.equal(action.preflight(args).ok, false);
  setLog('latest.log', now - DAY - 10000);
  fs.writeFileSync('servers/2/logs/2026-01-01.log.gz', 'rotated');
  assert.equal(action.preflight(args).ok, false);
  setLog('2026-01-01.log.gz', now - DAY - 5000);
  assert.equal(action.preflight(args).ok, true);
  fs.unlinkSync('servers/2/logs/2026-01-01.log.gz');
  fs.renameSync('servers/2/logs/latest.log', 'servers/2/logs/old');
  assert.equal(action.preflight(args).ok, false);
  fs.symlinkSync('old', 'servers/2/logs/latest.log');
  assert.equal(action.preflight(args).ok, false);
  fs.unlinkSync('servers/2/logs/latest.log');
  fs.renameSync('servers/2/logs/old', 'servers/2/logs/latest.log');
  fs.chmodSync('servers/2/logs/latest.log', 0);
  assert.equal(action.preflight(args).ok, false);
  fs.chmodSync('servers/2/logs/latest.log', 0o600);
  assert.equal(action.preflight(args).ok, true);
  state = 'true'; assert.throws(() => action.execute(args));
  state = 'starting'; setLog('latest.log', now); assert.throws(() => action.execute(args));
  assert.equal(killed, 0);
  setLog('latest.log', now - DAY - 10000); action.execute(args);
  assert.equal(killed, 1);
});

test('Quilt uses its nested server log and refuses missing evidence', t => {
  const oldCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-kill-quilt-'));
  process.chdir(dir);
  t.after(() => { process.chdir(oldCwd); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync('servers/3/server/logs', { recursive: true });
  fs.writeFileSync('servers/3/server.json', JSON.stringify({ software: 'quilt' }));
  const action = createStaleStartKillAction({ getState: () => 'starting', kill() {} }, { now: () => DAY * 3 });
  assert.equal(action.preflight({ serverId: '3' }).ok, false);
  fs.writeFileSync('servers/3/server/logs/latest.log', 'old');
  fs.utimesSync('servers/3/server/logs/latest.log', 1, 1);
  assert.equal(action.preflight({ serverId: '3' }).ok, true);
});
